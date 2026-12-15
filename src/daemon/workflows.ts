import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { WorkflowSchema } from '../shared/protocol.ts';
import type { AgentId, AgentSettings, Project, Schedule, Workflow } from '../shared/protocol.ts';
import { isMissing, writeFileWhole } from './store.ts';
import { newId, now } from './turn.ts';

// Who saved a workflow from this computer, rather than from a paired device.
export const COMPUTER = 'computer';

const REVIEW_MESSAGE =
  'This workflow is on hold until you confirm it: open it on the computer endjoy runs on and check its instructions.';
// Marks the seal of a workflow paused when the device that saved it lost Full access.
const PAUSED_PREFIX = 'paused:';

// How often the scheduler looks for workflows that are due.

const TICK_MS = 15_000;
const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

// When a schedule fires next after `from`, or undefined when it never will again
// (a run-once time that has passed).
function after(schedule: Schedule, from: number): string | undefined {
  if ('every' in schedule) {
    return new Date(from + schedule.every * UNIT_MS[schedule.unit]).toISOString();
  }
  if ('cron' in schedule) {
    const options = schedule.timeZone === undefined ? {} : { tz: schedule.timeZone };
    return Bun.cron.parse(schedule.cron, from, options)?.toISOString();
  }
  return Date.parse(schedule.at) > from ? schedule.at : undefined;
}

// How deep `@workflow` chains are followed, and how long the text they make may grow.
const MAX_CHAIN_DEPTH = 5;
const MAX_CHAINED_CHARS = 200_000;

const WORD_CHAR = /[\p{L}\p{N}_]/u;

// The other workflows a text names as `@Title`, matched without case and only
// where the mention starts and ends at a word boundary, so an email address is not one. Longer titles are matched first, and
// a matched mention is not matched again by a shorter title inside it.
function mentioned(text: string, workflows: Array<Workflow>): Array<Workflow> {
  let rest = text.toLowerCase();
  const found: Array<Workflow> = [];
  for (const workflow of workflows.toSorted((left, right) => right.title.length - left.title.length)) {
    const tag = `@${workflow.title.trim().toLowerCase()}`;
    if (tag === '@') {
      continue;
    }
    let at = rest.indexOf(tag);
    let hit = false;
    while (at !== -1) {
      if (!WORD_CHAR.test(rest.charAt(at - 1)) && !WORD_CHAR.test(rest.charAt(at + tag.length))) {
        hit = true;
        rest = `${rest.slice(0, at)}${' '.repeat(tag.length)}${rest.slice(at + tag.length)}`;
      }
      at = rest.indexOf(tag, at + 1);
    }
    if (hit) {
      found.push(workflow);
    }
  }
  return found;
}

// A workflow's instructions with those of every workflow it names as `@Title`
// appended, and theirs in turn, each workflow once.
export function chainedInstructions(workflow: Workflow, all: Array<Workflow>): string {
  const parts = [workflow.instructions];
  // A workflow waiting for review is named but not followed.
  const waiting = new Set(all.flatMap((item) => (item.review === true ? [item.id] : [])));
  const seen = new Set([workflow.id]);
  let level = [workflow];
  for (let depth = 0; depth < MAX_CHAIN_DEPTH && level.length > 0; depth += 1) {
    const next: Array<Workflow> = [];
    for (const from of level) {
      for (const named of mentioned(from.instructions, all)) {
        if (!seen.has(named.id) && waiting.has(named.id)) {
          seen.add(named.id);
          parts.push(
            `Workflow "${named.title.trim()}", named above as @${named.title.trim()}, is waiting for its owner to confirm it on their computer, so it is left out. Tell the user instead of doing its part.`,
          );
        } else if (!seen.has(named.id)) {
          seen.add(named.id);
          next.push(named);
          parts.push(
            `Workflow "${named.title.trim()}", named above as @${named.title.trim()}. Follow it where it is called for:\n${named.instructions}`,
          );
        }
      }
    }
    level = next;
  }
  const text = parts.join('\n\n');
  return text.length > MAX_CHAINED_CHARS
    ? `${text.slice(0, MAX_CHAINED_CHARS)}\n\n[Cut off here: the chained workflows are too long.]`
    : text;
}

// Throws a message the user can act on when a schedule cannot run.
export function checkSchedule(schedule: Schedule | undefined): void {
  if (schedule === undefined || 'every' in schedule) {
    return;
  }
  if ('at' in schedule) {
    if (Date.parse(schedule.at) <= Date.now()) {
      throw new Error('Pick a time in the future for a workflow that runs once.');
    }
    return;
  }
  let next: Date | null;
  try {
    next = Bun.cron.parse(schedule.cron, Date.now(), schedule.timeZone === undefined ? {} : { tz: schedule.timeZone });
  } catch (error) {
    throw new Error(`That schedule cannot be used: ${error instanceof Error ? error.message : String(error)}.`, {
      cause: error,
    });
  }
  if (next === null) {
    throw new Error('That cron expression never fires.');
  }
}

export interface WorkflowHost {
  projects(): Array<Project>;
  // Whether a paired device is still allowed to connect.
  deviceKnown(deviceId: string): boolean;
  defaultAgent(): AgentId | undefined;
  // Starts a conversation with the instructions and returns its id.
  start(project: Project, agent: AgentId, instructions: string, settings: AgentSettings | undefined): Promise<string>;
  isWorking(conversationId: string): boolean;
  changed(projectId: string): void;
}

// The workflows of every project, one JSON file each, and the scheduler that runs
// the repeating ones while the daemon is up.
export class Workflows {
  private readonly dataDir: string;
  private readonly host: WorkflowHost;

  constructor(dataDir: string, host: WorkflowHost) {
    this.dataDir = dataDir;
    this.host = host;
  }

  private folder(projectId: string): string {
    return join(this.dataDir, 'projects', projectId, 'workflows');
  }

  private key: Buffer | undefined;

  // The secret the seals are made with, created on first use and readable by
  // this user only.
  private async sealKey(): Promise<Buffer> {
    if (this.key === undefined) {
      const file = join(this.dataDir, 'workflow-seal.key');
      await mkdir(this.dataDir, { recursive: true });
      await writeFile(file, randomBytes(32), { flag: 'wx', mode: 0o600 }).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
          throw error;
        }
      });
      this.key = await readFile(file);
    }
    return this.key;
  }

  private async mac(workflow: Workflow, by: string): Promise<string> {
    // Everything that decides what a run does, and who saved it.
    const sealed = [
      workflow.projectId,
      workflow.id,
      workflow.title,
      workflow.instructions,
      workflow.agent ?? null,
      workflow.settings ?? null,
      workflow.schedule ?? null,
      workflow.collection ?? null,
      by,
    ];
    return createHmac('sha256', await this.sealKey())
      .update(JSON.stringify(sealed))
      .digest('hex');
  }

  private async needsReview(workflow: Workflow): Promise<boolean> {
    const seal = workflow.seal;
    if (seal === undefined) {
      return true;
    }
    const expected = Buffer.from(await this.mac(workflow, seal.by));
    const found = Buffer.from(seal.mac);
    if (expected.length !== found.length || !timingSafeEqual(expected, found)) {
      return true;
    }
    return seal.by !== COMPUTER && !this.host.deviceKnown(seal.by);
  }

  async list(projectId: string): Promise<Array<Workflow>> {
    let names: Array<string>;
    try {
      names = await readdir(this.folder(projectId));
    } catch (error) {
      if (isMissing(error)) {
        return [];
      }
      throw error;
    }
    const all = await Promise.all(
      names.map(async (name) => {
        const { review: _review, ...workflow } = WorkflowSchema.parse(
          JSON.parse(await readFile(join(this.folder(projectId), name), 'utf8')),
        );
        return (await this.needsReview(workflow)) ? { ...workflow, review: true } : workflow;
      }),
    );
    return all.toSorted((a, b) => a.title.localeCompare(b.title));
  }

  // Writes a workflow. With `by`, it is sealed as saved by them; without, it
  // keeps the seal it had, which still holds as long as what it does is the same.
  private async write(workflow: Workflow, by?: string): Promise<void> {
    const { review: _review, ...stored } = workflow;
    if (by !== undefined) {
      stored.seal = { by, mac: await this.mac(stored, by) };
    }
    await mkdir(this.folder(workflow.projectId), { recursive: true });
    await writeFileWhole(
      join(this.folder(workflow.projectId), `${workflow.id}.json`),
      `${JSON.stringify(stored, null, 2)}\n`,
    );
    this.host.changed(workflow.projectId);
  }

  // Pauses the workflows a device saved: they are sealed again as saved by a
  // device that does not exist, so they wait for review on the computer until
  // confirmed. Used when the device loses Full access.
  async pause(projectId: string, deviceId: string): Promise<void> {
    for (const workflow of await this.list(projectId)) {
      if (workflow.review !== true && workflow.seal?.by === deviceId) {
        await this.write(workflow, `${PAUSED_PREFIX}${deviceId}`);
      }
    }
  }

  // Saves a workflow that needs review as this computer's own. A repeating
  // run missed while it waited is skipped.
  async confirm(projectId: string, workflowId: string): Promise<void> {
    const workflow = await this.find(projectId, workflowId);
    const missed =
      workflow.schedule !== undefined &&
      !('at' in workflow.schedule) &&
      workflow.nextRunAt !== undefined &&
      workflow.nextRunAt < now();
    await this.write(
      missed && workflow.schedule ? { ...workflow, nextRunAt: after(workflow.schedule, Date.now()) } : workflow,
      COMPUTER,
    );
  }

  // Saves a workflow as `by` saved it: this computer, or a paired device.
  async save(
    input: Pick<Workflow, 'projectId' | 'title' | 'instructions' | 'agent' | 'schedule'> & {
      id?: string | undefined;
      // Left out, these keep what the workflow had; an empty collection clears it.
      settings?: AgentSettings | undefined;
      collection?: string | undefined;
    },
    by: string,
  ): Promise<string> {
    checkSchedule(input.schedule);
    const existing = (await this.list(input.projectId)).find((item) => item.id === input.id);
    if (existing?.review === true && by !== COMPUTER) {
      throw new Error(
        'The remote client that requested this work is no longer approved. Confirm this workflow on the computer endjoy runs on first.',
      );
    }
    const id = existing?.id ?? newId();
    await this.write(
      {
      ...existing,
      id,
      projectId: input.projectId,
      title: input.title,
      instructions: input.instructions,
      agent: input.agent,
      settings: input.settings ?? existing?.settings,
      collection: input.collection === undefined ? existing?.collection : input.collection || undefined,
      schedule: input.schedule,
      // Saving a schedule starts its clock again from now.
      nextRunAt: input.schedule ? after(input.schedule, Date.now()) : undefined,
      },
      by,
    );
    return id;
  }

  // Pins or archives a workflow; a field left out stays as it is.
  async update(
    projectId: string,
    workflowId: string,
    changes: { pinned?: boolean | undefined; archived?: boolean | undefined },
  ): Promise<void> {
    const workflow = await this.find(projectId, workflowId);
    if (changes.pinned !== undefined) {
      workflow.pinned = changes.pinned;
    }
    if (changes.archived !== undefined) {
      workflow.archived = changes.archived;
    }
    await this.write(workflow);
  }

  // Copies a workflow, on demand and never run yet, as saved by `by`.
  async duplicate(projectId: string, workflowId: string, by: string): Promise<void> {
    const {
      schedule: _schedule,
      nextRunAt: _next,
      lastRunAt: _last,
      lastConversationId: _conversation,
      review,
      ...rest
    } = await this.find(projectId, workflowId);
    if (review === true) {
      throw new Error(REVIEW_MESSAGE);
    }
    await this.write(
      { ...rest, id: newId(), title: `${rest.title || 'Untitled workflow'} (copy)`.slice(0, 500) },
      by,
    );
  }

  private async find(projectId: string, workflowId: string): Promise<Workflow> {
    const workflow = (await this.list(projectId)).find((item) => item.id === workflowId);
    if (!workflow) {
      throw new Error('That workflow no longer exists.');
    }
    return workflow;
  }

  async remove(projectId: string, workflowId: string): Promise<void> {
    await rm(join(this.folder(projectId), `${workflowId}.json`), { force: true });
    this.host.changed(projectId);
  }

  // Runs a workflow now and returns the id of the conversation it started. With
  // `as`, this run uses that agent and settings instead of the workflow's own.
  async run(project: Project, workflowId: string, as?: { agent: AgentId; settings?: AgentSettings }): Promise<string> {
    const all = await this.list(project.id);
    const workflow = await this.find(project.id, workflowId);
    if (workflow.review === true) {
      throw new Error(REVIEW_MESSAGE);
    }
    if (workflow.lastConversationId !== undefined && this.host.isWorking(workflow.lastConversationId)) {
      throw new Error('The previous run of this workflow is still working.');
    }
    const agent = as?.agent ?? workflow.agent ?? this.host.defaultAgent();
    if (!agent) {
      throw new Error('No agent is installed on this computer.');
    }
    const settings = as ? as.settings : workflow.settings;
    const conversationId = await this.host.start(project, agent, chainedInstructions(workflow, all), settings);
    await this.write({
      ...workflow,
      lastRunAt: now(),
      lastConversationId: conversationId,
      nextRunAt: workflow.schedule ? after(workflow.schedule, Date.now()) : undefined,
    });
    return conversationId;
  }

  // Starts the scheduler. Runs that came due while the daemon was off are skipped:
  // their clock restarts now.
  async startScheduler(): Promise<void> {
    await this.sealExisting();
    for (const project of this.host.projects()) {
      for (const workflow of await this.list(project.id)) {
        // A missed repeating run is skipped: its clock restarts now. A missed
        // one-time run stays due, so the first tick runs it.
        if (
          workflow.schedule &&
          !('at' in workflow.schedule) &&
          workflow.nextRunAt !== undefined &&
          workflow.nextRunAt < now()
        ) {
          await this.write({ ...workflow, nextRunAt: after(workflow.schedule, Date.now()) });
        }
      }
    }
    setInterval(() => {
      void this.tick();
    }, TICK_MS);
  }

  // Workflows saved before seals existed are sealed once, as this computer's
  // own; after that, a workflow without a seal needs review.
  private async sealExisting(): Promise<void> {
    const marker = join(this.dataDir, 'workflow-seals');
    if (await readFile(marker).then(() => true, () => false)) {
      return;
    }
    for (const project of this.host.projects()) {
      for (const workflow of await this.list(project.id)) {
        if (workflow.seal === undefined) {
          await this.write(workflow, COMPUTER);
        }
      }
    }
    await writeFile(marker, 'Workflows saved before this file existed were sealed as this computer\'s own.\n');
  }

  private async tick(): Promise<void> {
    for (const project of this.host.projects()) {
      for (const workflow of await this.list(project.id)) {
        if (
          workflow.schedule &&
          workflow.review !== true &&
          workflow.archived !== true &&
          workflow.nextRunAt !== undefined &&
          workflow.nextRunAt <= now()
        ) {
          // A run that cannot start (still working, no agent) waits for the next tick.
          await this.run(project, workflow.id).catch(() => undefined);
        }
      }
    }
  }
}
