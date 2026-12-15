import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  AgentIdSchema,
  ConversationEventSchema,
  ConversationSchema,
} from '../shared/protocol.ts';
import type {
  Account,
  AgentId,
  AgentSettings,
  Attachment,
  Conversation,
  ConversationEvent,
  ConversationStatus,
  Label,
  Project,
  Workflow,
} from '../shared/protocol.ts';
import { carryClaudeSession, carryCodexSession } from './accounts.ts';
import type { AccountStore } from './accounts.ts';
import { agentUsage, canForkSession, startTurn } from './agents.ts';
import { withAttachments } from './attachments.ts';
import { describeOpenThreads, readThreads, reply, setResolved, startThread } from './comments.ts';
import { docFile, listDocs, readDoc, readInstructions, treeFor, writeDoc } from './files.ts';
import { gitWorktreeEnsure, worktreePath } from './git.ts';
import { MAX_CHILDREN, newId, now } from './turn.ts';
import type { Turn } from './turn.ts';
import { readSecrets, runWithSecrets } from './secrets.ts';
import { isMissing, writeFileWhole } from './store.ts';

const TITLE_CHARS = 60;
// How much text of an imported conversation is kept, latest messages first.
const IMPORT_CHARS = 200_000;
const MAX_QUEUED = 1000;
// Waited after a usage limit's reset time before trying again, in case clocks differ.
const RESUME_MARGIN_MS = 30_000;
// Put before a message that is sent again to a session that already got it.
// How long an account counts as out of usage when the agent gave no reset time.
const UNKNOWN_RESET_MS = 3_600_000;
const FULL_PERCENT = 100;
const RESEND_NOTE =
  'Your work on the request below was cut short by a stop, an error or a usage limit, and it is being sent again. Continue from what you already did instead of starting over.';

export interface Notifier {
  registerProcess(project: Project, conversationId: string, pid: number, command: string): Promise<void>;
  startTool(project: Project, slug: string, restart: boolean): Promise<string>;
  conversationsChanged(projectId: string): void;
  event(conversationId: string, event: ConversationEvent): void;
  delta(conversationId: string, text: string): void;
  // A doc's comment threads changed.
  commentsChanged(projectId: string, doc: string): void;
  // The project's workflows, for the workflow tools.
  listWorkflows(projectId: string): Promise<Array<Workflow>>;
  // Creates a workflow, or replaces the one with `id`. Resolves with its id.
  saveWorkflow(input: WorkflowInput): Promise<string>;
  // Runs a workflow now. Resolves with the id of the conversation it started.
  runWorkflow(project: Project, workflowId: string): Promise<string>;
}

export type WorkflowInput = Pick<Workflow, 'projectId' | 'title' | 'instructions' | 'agent' | 'schedule'> & {
  id?: string | undefined;
};

interface Loaded {
  conversation: Conversation;
  events: Array<ConversationEvent>;
}

// Messages an agent has not seen, as plain text to put before the user's new message.
// Returns an empty string when there is nothing to tell.
function retell(events: Array<ConversationEvent>): string {
  const lines = events.flatMap((event) => {
    if (event.kind === 'user') {
      return [`User: ${event.text}`];
    }
    return event.kind === 'assistant' ? [`Assistant (${event.agent ?? 'agent'}): ${event.text}`] : [];
  });
  if (lines.length === 0) {
    return '';
  }
  return `Messages in this conversation that you have not seen yet, oldest first:\n\n${lines.join('\n\n')}\n\nThe user now writes:\n\n`;
}

function accountKey(agent: AgentId, account: Account | undefined): string {
  return `${agent}:${account?.id ?? ''}`;
}

function accountName(account: Account | undefined): string {
  return account === undefined ? 'the terminal sign-in' : `the account "${account.label}"`;
}

// Conversations of every project, each stored as a folder holding `meta.json`
// and an append-only `events.jsonl`, plus the agent turns currently running.
export class Conversations {
  private readonly loaded = new Map<string, Loaded>();
  private readonly turns = new Map<string, Turn>();
  // The saving of each ended turn's outcome, still going on.
  private readonly settling = new Map<string, Promise<void>>();
  private readonly approvals = new Map<string, (allow: boolean) => void>();
  private readonly questions = new Map<string, (answers: Array<string> | undefined) => void>();
  // Callers waiting for a conversation to have nothing left to do.
  private readonly idleWaiters = new Map<string, Array<() => void>>();
  // Timers of conversations waiting for a usage limit to lift.
  private readonly resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Accounts that hit a usage limit, keyed by `accountKey`, with when it lifts in milliseconds.
  private readonly exhausted = new Map<string, number>();
  // How many agents may work at once across all projects; 0 for no limit.
  private agentsAtOnce = 0;
  // Conversations waiting for a free place, first in first out, with what starts each.
  private readonly waitingLine: Array<{ id: string; start: () => Promise<void> }> = [];
  // Waiting conversations hold a stand-in in `turns`, so they count as busy:
  // messages sent to them queue, and Stop takes them out of the line.
  private readonly standIns = new Set<string>();
  // Conversations to start even when every place is taken ("Start now").
  private readonly skipLine = new Set<string>();
  private readonly dataDir: string;
  private readonly accounts: AccountStore;
  private readonly notifier: Notifier;

  constructor(dataDir: string, accounts: AccountStore, notifier: Notifier) {
    this.dataDir = dataDir;
    this.accounts = accounts;
    this.notifier = notifier;
  }

  private folder(projectId: string, conversationId = ''): string {
    return join(this.dataDir, 'projects', projectId, 'conversations', conversationId);
  }

  async list(projectId: string): Promise<Array<Conversation>> {
    let ids: Array<string>;
    try {
      ids = await readdir(this.folder(projectId));
    } catch (error) {
      if (isMissing(error)) {
        return [];
      }
      throw error;
    }
    // A conversation whose files cannot be read is left out and reported, so the
    // others still load and the daemon still starts.
    const all = await Promise.all(
      ids.map(async (id) =>
        this.load(projectId, id).then(
          (loaded) => [loaded.conversation],
          (error: unknown) => {
            process.stderr.write(`Skipped conversation ${id} of ${projectId}: ${String(error)}\n`);
            return [];
          },
        ),
      ),
    );
    return all.flat().toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async open(projectId: string, conversationId: string): Promise<Loaded> {
    return this.load(projectId, conversationId);
  }

  async start(
    project: Project,
    agent: AgentId,
    text: string,
    settings: AgentSettings | undefined,
    attachments: Array<Attachment>,
    parent?: { id: string; title: string },
    // The worktree to work in, created first if needed.
    worktree?: string,
  ): Promise<Loaded> {
    if (worktree !== undefined) {
      await gitWorktreeEnsure(project, worktree);
    }
    const conversation: Conversation = {
      id: newId(),
      projectId: project.id,
      title: (text.split('\n')[0] ?? '').slice(0, TITLE_CHARS),
      agent,
      status: 'ready',
      createdAt: now(),
      updatedAt: now(),
      completed: false,
      pinned: false,
      unread: false,
      forkSession: false,
      sessions: {},
      settings: {},
      suggestions: [],
      queue: [],
      parent,
      worktree: worktree?.trim(),
    };
    await mkdir(this.folder(project.id, conversation.id), { recursive: true });
    const item: Loaded = { conversation, events: [] };
    this.loaded.set(conversation.id, item);
    await this.run(project, item, text, agent, settings, attachments);
    return item;
  }

  // Adds a conversation from another app's messages. Nothing runs; the first
  // message sent in it starts a new agent session that is told the earlier ones.
  async importPast(
    projectId: string,
    past: { agent: AgentId; sessionId: string; title: string; updatedAt: string },
    messages: Array<{ role: 'user' | 'assistant'; text: string; at: string }>,
    completed: boolean,
  ): Promise<void> {
    // Messages that follow each other from the agent become one reply.
    const merged: Array<{ role: 'user' | 'assistant'; text: string; at: string }> = [];
    for (const message of messages) {
      const last = merged.at(-1);
      if (last?.role === 'assistant' && message.role === 'assistant') {
        last.text = `${last.text}\n\n${message.text}`;
      } else {
        merged.push({ ...message });
      }
    }
    // The earlier messages are retold to the next agent, so very long
    // conversations keep only their latest part.
    let kept = merged.length;
    let size = 0;
    while (kept > 0 && size + (merged[kept - 1]?.text.length ?? 0) <= IMPORT_CHARS) {
      kept -= 1;
      size += merged[kept]?.text.length ?? 0;
    }
    const events: Array<ConversationEvent> = [];
    const firstAt = merged[0]?.at || past.updatedAt;
    if (kept > 0) {
      events.push({ kind: 'note', id: newId(), at: firstAt, text: `${kept} earlier messages were too long to import.` });
    }
    for (const message of merged.slice(kept)) {
      const at = message.at || past.updatedAt;
      events.push(
        message.role === 'user'
          ? { kind: 'user', id: newId(), at, text: message.text }
          : { kind: 'assistant', id: newId(), at, text: message.text, agent: past.agent },
      );
    }
    const conversation: Conversation = {
      id: newId(),
      projectId,
      title: past.title.slice(0, TITLE_CHARS),
      agent: past.agent,
      status: 'ready',
      createdAt: firstAt,
      updatedAt: past.updatedAt,
      completed,
      pinned: false,
      unread: false,
      forkSession: false,
      sessions: {},
      settings: {},
      suggestions: [],
      queue: [],
      importedFrom: past.sessionId,
    };
    const folder = this.folder(projectId, conversation.id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'events.jsonl'), events.map((event) => `${JSON.stringify(event)}\n`).join(''));
    await this.save({ conversation, events });
  }

  // Copies a conversation. Nothing runs until the user sends a message in the
  // copy; its agent then continues from a branch of the original's session.
  async fork(projectId: string, conversationId: string): Promise<Loaded> {
    const source = await this.load(projectId, conversationId);
    const conversation: Conversation = {
      id: newId(),
      projectId,
      title: source.conversation.title,
      agent: source.conversation.agent,
      status: 'ready',
      createdAt: now(),
      updatedAt: now(),
      completed: false,
      pinned: false,
      unread: false,
      forkSession: true,
      sessions: {},
      settings: { ...source.conversation.settings },
      suggestions: [],
      forkedFrom: { id: source.conversation.id, title: source.conversation.title },
      queue: [],
    };
    // Approvals still waiting for an answer stay with the original.
    const events = source.events.filter(
      (event) => !(event.kind === 'approval' && event.decision === 'pending'),
    );
    const folder = this.folder(projectId, conversation.id);
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'events.jsonl'),
      events.map((event) => `${JSON.stringify(event)}\n`).join(''),
    );
    // Agents that can branch off a session do so on first use. The others have
    // no session here and are told the copied messages instead.
    for (const [agent, session] of Object.entries(source.conversation.sessions)) {
      const id = AgentIdSchema.parse(agent);
      if (canForkSession(id)) {
        conversation.sessions[id] = {
          id: session.id,
          seen: events.length,
          fork: true,
          instructions: session.instructions,
          systemInstructions: session.systemInstructions,
          account: session.account,
        };
      }
    }
    const item: Loaded = { conversation, events: [...events] };
    this.loaded.set(conversation.id, item);
    await this.save(item);
    return item;
  }

  // Sends a message, or queues it when the agent is still working.
  async send(
    project: Project,
    conversationId: string,
    text: string,
    agent: AgentId | undefined,
    settings: AgentSettings | undefined,
    sendNow: boolean,
    attachments: Array<Attachment>,
    // Hold the message until this other conversation finishes its turn.
    after?: string,
  ): Promise<void> {
    const item = await this.load(project.id, conversationId);
    if (after !== undefined) {
      if (after === conversationId) {
        throw new Error('A conversation cannot wait for itself.');
      }
      const target = await this.load(project.id, after).catch(() => undefined);
      if (!target) {
        throw new Error('The conversation to wait for is not in this project.');
      }
      // While it works, the message is held in the queue. Once it has finished,
      // the message goes as if sent now.
      if (this.turns.has(after)) {
        if (item.conversation.queue.length >= MAX_QUEUED) {
          throw new Error("This conversation's queue is full. Remove queued messages first.");
        }
        item.conversation.queue.push({
          id: newId(),
          text,
          agent,
          settings,
          attachments,
          after: { conversationId: after, title: target.conversation.title },
        });
        await this.save(item);
        return;
      }
    }
    const turn = this.turns.get(conversationId);
    if (!turn) {
      await this.run(project, item, text, agent, settings, attachments);
      return;
    }
    // "Send now" reaches the working agent directly when it can take a message
    // mid-work and the message does not ask for another agent. Otherwise it queues.
    // An agent that is only watching background work is free to take it too.
    const sameAgent = agent === undefined || agent === item.conversation.agent;
    const watching = item.conversation.status === 'watching';
    if ((sendNow || watching) && sameAgent && turn.steer) {
      item.conversation.suggestions = [];
      await this.record(item, { kind: 'user', id: newId(), at: now(), text, attachments });
      turn.steer(withAttachments(text, attachments));
      if (watching) {
        await this.setStatus(item, 'working');
      }
      return;
    }
    if (item.conversation.queue.length >= MAX_QUEUED) {
      throw new Error("This conversation's queue is full. Remove queued messages first.");
    }
    item.conversation.queue.push({ id: newId(), text, agent, settings, attachments });
    await this.save(item);
  }

  async removeQueued(projectId: string, conversationId: string, queuedId: string): Promise<void> {
    const item = await this.load(projectId, conversationId);
    item.conversation.queue = item.conversation.queue.filter((queued) => queued.id !== queuedId);
    await this.save(item);
  }

  async editQueued(
    projectId: string,
    conversationId: string,
    queuedId: string,
    change: { text: string | undefined; moveUp: boolean },
  ): Promise<void> {
    const item = await this.load(projectId, conversationId);
    const { queue } = item.conversation;
    const index = queue.findIndex((queued) => queued.id === queuedId);
    const queued = queue[index];
    if (queued === undefined) {
      throw new Error('That message has already been sent.');
    }
    if (change.text !== undefined) {
      queued.text = change.text;
    }
    if (change.moveUp && index > 0) {
      queue.splice(index - 1, 2, queued, queue[index - 1] ?? queued);
    }
    await this.save(item);
  }

  async update(
    projectId: string,
    conversationId: string,
    changes: {
      completed: boolean | undefined;
      pinned: boolean | undefined;
      unread: boolean | undefined;
      title: string | undefined;
      label: Label | null | undefined;
      snoozedUntil: string | null | undefined;
    },
  ): Promise<void> {
    const item = await this.load(projectId, conversationId);
    const { conversation } = item;
    if (changes.completed === true && (this.turns.has(conversationId) || conversation.queue.length > 0)) {
      throw new Error('The agent is still working or has queued messages. Stop it first.');
    }
    conversation.completed = changes.completed ?? conversation.completed;
    conversation.pinned = changes.pinned ?? conversation.pinned;
    conversation.unread = changes.unread ?? conversation.unread;
    if (changes.title !== undefined) {
      conversation.title = changes.title;
      conversation.renamed = true;
    }
    if (changes.label !== undefined) {
      conversation.label = changes.label ?? undefined;
    }
    if (changes.snoozedUntil !== undefined) {
      conversation.snoozedUntil = changes.snoozedUntil ?? undefined;
    }
    await this.save(item);
  }

  // Resolves once the conversation's agent has finished and nothing is queued.
  private async whenIdle(conversationId: string): Promise<void> {
    if (!this.turns.has(conversationId)) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.idleWaiters.set(conversationId, [...(this.idleWaiters.get(conversationId) ?? []), resolve]);
    });
  }

  // Sends the last user message again: after a stop, a failure, or a usage limit,
  // with the same agent and settings or, for Retry with, others.
  async retry(
    project: Project,
    conversationId: string,
    agent?: AgentId,
    settings?: AgentSettings,
  ): Promise<void> {
    const item = await this.load(project.id, conversationId);
    if (this.turns.has(conversationId)) {
      throw new Error('The agent is already working.');
    }
    const last = item.events.findLast((event) => event.kind === 'user');
    if (last?.kind !== 'user') {
      throw new Error('There is no message to send again.');
    }
    const known = item.conversation.sessions[agent ?? item.conversation.agent] !== undefined;
    const text = known ? `${RESEND_NOTE}\n\n${last.text}` : last.text;
    await this.run(project, item, text, agent, settings, last.attachments ?? [], true);
  }

  // Moves a conversation that works in the project folder into a worktree. Agent
  // sessions belong to the folder they started in, so each agent starts a new
  // session there and is told the conversation, as after a removed account.
  async moveToWorktree(project: Project, conversationId: string, name: string): Promise<void> {
    const item = await this.load(project.id, conversationId);
    if (this.turns.has(conversationId) || item.conversation.queue.length > 0) {
      throw new Error('The agent is still working or has queued messages. Wait for it first.');
    }
    if (item.conversation.worktree !== undefined) {
      throw new Error(`This conversation already works in the worktree ${item.conversation.worktree}.`);
    }
    const clean = name.trim();
    await gitWorktreeEnsure(project, clean);
    item.conversation.worktree = clean;
    item.conversation.sessions = {};
    await this.record(item, {
      kind: 'note',
      id: newId(),
      at: now(),
      text: `Moved to the worktree ${clean}. Uncommitted changes in the project folder stay there. The agent starts a new session in the worktree and is told this conversation.`,
    });
    await this.save(item);
  }

  // Shrinks the history of the conversation's current agent session to a summary,
  // so it costs less and leaves room. `note` says what the summary must keep.
  async compact(project: Project, conversationId: string, note: string): Promise<void> {
    const item = await this.load(project.id, conversationId);
    if (this.turns.has(conversationId) || item.conversation.queue.length > 0) {
      throw new Error('The agent is still working or has queued messages. Wait for it first.');
    }
    const { agent } = item.conversation;
    if (agent !== 'claude' && agent !== 'codex') {
      throw new Error('Only Claude Code and Codex conversations can be compacted.');
    }
    if (item.conversation.sessions[agent] === undefined) {
      throw new Error('This agent has no session here yet. There is nothing to compact.');
    }
    await this.record(item, { kind: 'note', id: newId(), at: now(), text: 'Compacting the conversation.' });
    await this.run(project, item, note, undefined, undefined, [], true, undefined, true);
  }

  // Sets the timer that retries an out-of-usage conversation at its reset time.
  private armResume(project: Project, item: Loaded): void {
    const { id, resumeAt } = item.conversation;
    clearTimeout(this.resumeTimers.get(id));
    if (item.conversation.status !== 'out-of-usage' || resumeAt === undefined) {
      return;
    }
    const wait = Math.max(0, Date.parse(resumeAt) - Date.now()) + RESUME_MARGIN_MS;
    this.resumeTimers.set(
      id,
      setTimeout(() => {
        // Still out of usage, or anything else: the conversation records it itself.
        void this.retry(project, id).catch(() => undefined);
      }, wait),
    );
  }

  // After a restart: finds the conversations waiting for usage and sets their timers again.
  async armWaiting(projects: Array<Project>): Promise<void> {
    for (const project of projects) {
      for (const conversation of await this.list(project.id)) {
        const item = this.loaded.get(conversation.id);
        if (item) {
          this.armResume(project, item);
        }
      }
    }
  }

  setAgentsAtOnce(limit: number): void {
    this.agentsAtOnce = limit;
    this.startWaiting();
  }

  // Starts waiting conversations while there is room, in the order they came.
  private startWaiting(): void {
    while (this.waitingLine.length > 0 && !this.full()) {
      const next = this.waitingLine.shift();
      if (next) {
        this.leaveLine(next.id);
        void next.start();
      }
    }
  }

  private full(): boolean {
    return this.agentsAtOnce > 0 && this.turns.size - this.standIns.size >= this.agentsAtOnce;
  }

  private leaveLine(conversationId: string): void {
    this.standIns.delete(conversationId);
    this.turns.delete(conversationId);
    const at = this.waitingLine.findIndex((entry) => entry.id === conversationId);
    if (at !== -1) {
      this.waitingLine.splice(at, 1);
    }
  }

  // Starts a waiting conversation at once, past the limit.
  startNow(conversationId: string): void {
    const entry = this.waitingLine.find((candidate) => candidate.id === conversationId);
    if (!entry) {
      throw new Error('This conversation is not waiting.');
    }
    this.leaveLine(conversationId);
    this.skipLine.add(conversationId);
    void entry.start();
  }

  isWorking(conversationId: string): boolean {
    return this.turns.has(conversationId);
  }

  stop(conversationId: string): void {
    this.turns.get(conversationId)?.stop();
  }

  // Deletes a conversation with all its files. A turn still running is stopped
  // first, and its outcome saved, so nothing writes into the folder afterwards.
  async remove(projectId: string, conversationId: string): Promise<void> {
    await this.load(projectId, conversationId).catch((error: unknown) => {
      throw isMissing(error) ? new Error('That conversation was already deleted.') : error;
    });
    this.leaveLine(conversationId);
    this.turns.get(conversationId)?.stop();
    await this.settling.get(conversationId)?.catch(() => {});
    this.loaded.delete(conversationId);
    await rm(this.folder(projectId, conversationId), { recursive: true, force: true });
    this.notifier.conversationsChanged(projectId);
  }

  answerApproval(approvalId: string, allow: boolean): void {
    this.approvals.get(approvalId)?.(allow);
  }

  // `answers` is undefined when the user dismissed the questions.
  answerQuestion(questionId: string, answers: Array<string> | undefined): void {
    this.questions.get(questionId)?.(answers);
  }

  private async load(projectId: string, conversationId: string): Promise<Loaded> {
    const cached = this.loaded.get(conversationId);
    if (cached) {
      return cached;
    }
    const folder = this.folder(projectId, conversationId);
    const conversation = ConversationSchema.parse(
      JSON.parse(await readFile(join(folder, 'meta.json'), 'utf8')),
    );
    // Nothing runs right after a restart, so a conversation saved mid-work was cut short.
    if (
      conversation.status === 'working' ||
      conversation.status === 'waiting' ||
      conversation.status === 'watching' ||
      conversation.status === 'needs-input'
    ) {
      conversation.status = 'stopped';
    }
    // Nothing runs after a restart either, so a message held for another
    // conversation has nothing left to wait for. The queue shows as paused.
    if (conversation.queue.some((queued) => queued.after !== undefined)) {
      conversation.queue = conversation.queue.map(({ after: _after, ...queued }) => queued);
      if (conversation.status === 'ready') {
        conversation.status = 'stopped';
      }
    }
    const byId = new Map<string, ConversationEvent>();
    const lines = await readFile(join(folder, 'events.jsonl'), 'utf8').catch((error: unknown) => {
      if (isMissing(error)) {
        return '';
      }
      throw error;
    });
    for (const line of lines.split('\n')) {
      if (line !== '') {
        const event = ConversationEventSchema.parse(JSON.parse(line));
        byId.set(event.id, event);
      }
    }
    const item: Loaded = { conversation, events: [...byId.values()] };
    // Files from before agents could be switched hold one session id for the one agent.
    if (conversation.sessionId !== undefined) {
      conversation.sessions[conversation.agent] ??= {
        id: conversation.sessionId,
        seen: item.events.length,
        fork: conversation.forkSession,
      };
      delete conversation.sessionId;
    }
    this.loaded.set(conversationId, item);
    return item;
  }

  private async save(item: Loaded): Promise<void> {
    const { id, projectId } = item.conversation;
    await writeFileWhole(
      join(this.folder(projectId, id), 'meta.json'),
      `${JSON.stringify(item.conversation, null, 2)}\n`,
    );
    this.notifier.conversationsChanged(projectId);
  }

  private async setStatus(item: Loaded, status: ConversationStatus): Promise<void> {
    item.conversation.status = status;
    item.conversation.updatedAt = now();
    await this.save(item);
  }

  private async record(item: Loaded, event: ConversationEvent): Promise<void> {
    const index = item.events.findIndex((existing) => existing.id === event.id);
    if (index === -1) {
      item.events.push(event);
    } else {
      item.events[index] = event;
    }
    const { id, projectId } = item.conversation;
    this.notifier.event(id, event);
    await appendFile(join(this.folder(projectId, id), 'events.jsonl'), `${JSON.stringify(event)}\n`);
  }

  // A conversation moving to another account keeps its Claude Code or Codex
  // session: the session's files are copied to that account's folder and it
  // goes on there. For other agents, or when the copy fails, it resolves
  // undefined and the agent starts a new session that is told the conversation.
  private async carry(
    agent: AgentId,
    session: Conversation['sessions'][AgentId],
    to: Account | undefined,
  ): Promise<Conversation['sessions'][AgentId]> {
    const from = this.accounts.find(session?.account);
    // A session whose account was removed has no folder to copy from.
    if (
      (agent !== 'claude' && agent !== 'codex') ||
      session === undefined ||
      (session.account !== undefined && from === undefined)
    ) {
      return undefined;
    }
    const carry = agent === 'claude' ? carryClaudeSession : carryCodexSession;
    const carried = await carry(session.id, from, to).catch(() => false);
    return carried ? { ...session, account: to?.id } : undefined;
  }

  // Another account of the agent that is signed in and has usage left, to move
  // a conversation to when its account hits a limit. Undefined when there is none.
  private async otherAccount(
    agent: AgentId,
    current: Account | undefined,
  ): Promise<{ account: Account | undefined } | undefined> {
    // An API key account bills per use, so a conversation never moves to one by itself.
    const saved = this.accounts.list().filter((account) => account.agent === agent && account.api === undefined);
    if (saved.length === 0) {
      return undefined;
    }
    // The default sign-in first, then the saved accounts in the order they were added.
    for (const candidate of [undefined, ...saved]) {
      const until = this.exhausted.get(accountKey(agent, candidate));
      if (candidate?.id === current?.id || (until !== undefined && until > Date.now())) {
        continue;
      }
      const usage = await agentUsage(agent, candidate).catch(() => undefined);
      const full = usage?.limits.some(
        (limit) =>
          limit.usedPercent >= FULL_PERCENT &&
          (limit.resetsAt === undefined || Date.parse(limit.resetsAt) > Date.now()),
      );
      if (usage !== undefined && usage.account !== '' && full !== true) {
        return { account: candidate };
      }
    }
    return undefined;
  }

  private async run(
    project: Project,
    item: Loaded,
    text: string,
    agent: AgentId | undefined,
    settings: AgentSettings | undefined,
    attachments: Array<Attachment>,
    // True when the last user message is sent again: it is already in the conversation.
    resend = false,
    // Set to start a new session on this account instead of the usual one.
    moveTo?: { account: Account | undefined },
    // Compact the agent's session instead of sending a message. `text` is the note.
    compact = false,
  ): Promise<void> {
    const { conversation } = item;
    clearTimeout(this.resumeTimers.get(conversation.id));
    conversation.resumeAt = undefined;
    conversation.agent = agent ?? conversation.agent;
    const working = conversation.agent;
    if (settings) {
      conversation.settings[working] = settings;
    }
    const kept = moveTo ? await this.carry(working, conversation.sessions[working], moveTo.account) : conversation.sessions[working];
    // A session lives in the folder of the account it started on. If that account
    // was removed, the agent starts a new session and is told the conversation instead.
    const session =
      kept?.account !== undefined && !this.accounts.has(kept.account) ? undefined : kept;
    // An existing session keeps its account. A new one takes the project's choice.
    const account = moveTo
      ? moveTo.account
      : this.accounts.find(session ? session.account : project.accounts[working]);
    const instructions = await readInstructions(await treeFor(this.dataDir, project, true));
    // What others said here since this agent last worked, or everything if it never did.
    // A message sent again is already among the events; it is not told twice.
    const lastUser = resend ? item.events.findLast((event) => event.kind === 'user') : undefined;
    const missed = retell(item.events.slice(session?.seen ?? 0).filter((event) => event !== lastUser));
    // File writes are chained so events land on disk in the order they happened.
    let writes: Promise<void> = Promise.resolve();
    const record = (event: ConversationEvent): void => {
      const labelled = event.kind === 'assistant' ? { ...event, agent: working } : event;
      writes = writes.then(async () => this.record(item, labelled));
    };
    let stopped = false;
    let children = 0;

    // A new message reopens a completed conversation.
    conversation.completed = false;
    conversation.suggestions = [];
    conversation.forkSession = false;
    conversation.snoozedUntil = undefined;
    if (!resend) {
      await this.record(item, { kind: 'user', id: newId(), at: now(), text, attachments });
    }
    // Every place is taken: the message waits its turn, already in the conversation.
    if (this.full() && !this.skipLine.delete(conversation.id)) {
      this.waitingLine.push({
        id: conversation.id,
        start: async () => this.run(project, item, text, agent, settings, attachments, true, moveTo, compact),
      });
      this.standIns.add(conversation.id);
      this.turns.set(conversation.id, {
        done: Promise.resolve({}),
        stop: () => {
          this.leaveLine(conversation.id);
          void this.setStatus(item, 'stopped').then(async () => {
            this.releaseIdle(conversation.id);
            await this.releaseHeld(project, conversation.id);
          });
        },
      });
      await this.setStatus(item, 'waiting');
      return;
    }
    await this.setStatus(item, 'working');

    // Shows an approval card and resolves with the user's answer.
    const requestApproval = async (
      toolName: string,
      input: string,
      signal: AbortSignal,
    ): Promise<boolean> => {
      const approval = {
        kind: 'approval',
        id: newId(),
        at: now(),
        toolName,
        input,
        decision: 'pending',
      } as const;
      // Registered before the card is shown, so an answer can never arrive too early.
      const answer = new Promise<boolean>((resolve) => {
        this.approvals.set(approval.id, resolve);
        signal.addEventListener('abort', () => {
          resolve(false);
        });
      });
      record(approval);
      // A snoozed conversation comes back when its agent needs the user.
      conversation.snoozedUntil = undefined;
      await this.setStatus(item, 'needs-input');
      const allow = await answer;
      this.approvals.delete(approval.id);
      record({ ...approval, decision: allow ? 'allowed' : 'denied' });
      if (!stopped) {
        await this.setStatus(item, 'working');
      }
      return allow;
    };

    const turn = startTurn(
      working,
      {
        // A conversation tied to a worktree works in that copy of the project.
        cwd:
          conversation.worktree === undefined
            ? project.path
            : worktreePath(project, conversation.worktree),
        // A session carried to another account already holds the request cut short.
        text: compact
          ? text
          : missed + withAttachments(moveTo && session ? `${RESEND_NOTE}\n\n${text}` : text, attachments),
        compact,
        sessionId: session?.id,
        forkSession: session?.fork ?? false,
        settings: conversation.settings[working] ?? {},
        account,
        instructions,
        systemInstructions: session?.systemInstructions ?? session?.instructions ?? instructions,
        announceInstructions: instructions !== (session?.instructions ?? ''),
      },
      {
        onSessionId: (id) => {
          conversation.sessions[working] = {
            id,
            seen: session?.seen ?? 0,
            fork: false,
            instructions,
            systemInstructions: session?.systemInstructions ?? session?.instructions ?? instructions,
            account: account?.id,
          };
        },
        onDelta: (delta) => {
          this.notifier.delta(conversation.id, delta);
        },
        onEvent: record,
        askUser: async (questions, signal) => {
          const card = { kind: 'question', id: newId(), at: now(), questions } as const;
          // Registered before the card is shown, so an answer can never arrive too early.
          const answer = new Promise<Array<string> | undefined>((resolve) => {
            this.questions.set(card.id, resolve);
            signal.addEventListener('abort', () => {
              resolve(undefined);
            });
          });
          record(card);
          conversation.snoozedUntil = undefined;
          await this.setStatus(item, 'needs-input');
          const answers = await answer;
          this.questions.delete(card.id);
          record(answers ? { ...card, answers } : { ...card, dismissed: true });
          if (!stopped) {
            await this.setStatus(item, 'working');
          }
          return answers;
        },
        suggestNextSteps: (steps) => {
          conversation.suggestions = steps;
        },
        nameConversation: (title) => {
          // A title the user chose stays.
          if (!conversation.renamed) {
            conversation.title = title;
            void this.save(item);
          }
        },
        listDocs: async () => listDocs(await treeFor(this.dataDir, project, true)),
        readDoc: async (name) => {
          const tree = await treeFor(this.dataDir, project, true);
          const content = await readDoc(tree, name);
          return content + describeOpenThreads(await readThreads(tree, docFile(name)), content);
        },
        commentDoc: async ({ name, text, quote, threadId, resolve }) => {
          const tree = await treeFor(this.dataDir, project, true);
          const doc = docFile(name);
          // Reading checks the doc exists before a thread is kept for it.
          const content = await readDoc(tree, doc);
          let done: string;
          if (threadId === undefined) {
            if (quote === undefined || text === undefined) {
              return 'Give quote and text to start a thread, or threadId to reply or resolve.';
            }
            if (!content.includes(quote)) {
              return 'Those words are not in the doc. Quote them exactly.';
            }
            done = `Started thread ${await startThread(tree, doc, quote, text, conversation.agent)}.`;
          } else {
            const parts: Array<string> = [];
            if (text !== undefined) {
              await reply(tree, doc, threadId, text, conversation.agent);
              parts.push('Replied.');
            }
            if (resolve !== undefined) {
              await setResolved(tree, doc, threadId, resolve);
              parts.push(resolve ? 'Resolved.' : 'Reopened.');
            }
            if (parts.length === 0) {
              return 'Give text to reply, or resolve to resolve or reopen the thread.';
            }
            done = parts.join(' ');
          }
          this.notifier.commentsChanged(project.id, doc);
          return done;
        },
        writeDoc: async (name, content) =>
          writeDoc(await treeFor(this.dataDir, project, true), name, content),
        listSecrets: async () => (await readSecrets(this.dataDir, project.id)).map((secret) => secret.name),
        runWithSecrets: async (command, signal) =>
          runWithSecrets(
            this.dataDir,
            project.id,
            conversation.worktree === undefined ? project.path : worktreePath(project, conversation.worktree),
            command,
            signal,
          ),
        registerProcess: async (pid, command) =>
          this.notifier.registerProcess(project, conversation.id, pid, command),
        startTool: async (slug, restart) => this.notifier.startTool(project, slug, restart),
        listWorkflows: async () => this.notifier.listWorkflows(project.id),
        // A saved workflow can run later without anyone watching, so the user approves each save and run.
        saveWorkflow: async (input, signal) => {
          const shown = JSON.stringify(input, null, 2);
          if (!(await requestApproval('save_workflow', shown, signal))) {
            throw new Error('The user did not approve this workflow. Nothing was saved.');
          }
          return this.notifier.saveWorkflow({ ...input, projectId: project.id });
        },
        runWorkflow: async (workflowId, signal) => {
          const workflow = (await this.notifier.listWorkflows(project.id)).find((item) => item.id === workflowId);
          if (!workflow) {
            throw new Error('No workflow of this project has that id. Use list_workflows.');
          }
          if (!(await requestApproval('run_workflow', workflow.title || workflow.instructions, signal))) {
            throw new Error('The user did not approve running this workflow.');
          }
          return this.notifier.runWorkflow(project, workflowId);
        },
        startConversation: async (task, childAgent, signal) => {
          children += 1;
          if (children > MAX_CHILDREN) {
            throw new Error(`One request can start at most ${MAX_CHILDREN} conversations.`);
          }
          // The child gets the parent's settings for the same agent, so it never
          // works with broader permissions than the conversation that started it.
          // Another agent runs on its own defaults, so the user approves that first.
          const agentForChild = childAgent ?? working;
          if (agentForChild !== working) {
            const handOff = JSON.stringify({ agent: agentForChild, task }, null, 2);
            if (!(await requestApproval('start_conversation', handOff, signal))) {
              throw new Error(
                `The user did not approve handing this task to ${agentForChild}. Do it yourself or ask what they prefer.`,
              );
            }
          }
          const child = await this.start(
            project,
            agentForChild,
            task,
            agentForChild === working ? conversation.settings[working] : undefined,
            [],
            { id: conversation.id, title: conversation.title },
            // A child works where its parent works.
            conversation.worktree,
          );
          const childId = child.conversation.id;
          signal.addEventListener('abort', () => {
            this.stop(childId);
          });
          await this.whenIdle(childId);
          const reply = child.events.findLast((event) => event.kind === 'assistant');
          const { status, title } = child.conversation;
          if (status !== 'ready') {
            const partial =
              reply?.kind === 'assistant'
                ? ` Its last message, which is not a final reply:\n${reply.text}`
                : '';
            throw new Error(`The conversation "${title}" did not finish (${status}).${partial}`);
          }
          if (reply?.kind !== 'assistant') {
            return `The conversation "${title}" finished without a reply.`;
          }
          return reply.text;
        },
        listConversations: async () =>
          (await this.list(project.id))
            .filter((other) => other.id !== conversation.id)
            .map((other) => ({ id: other.id, title: other.title, status: other.status, agent: other.agent })),
        messageConversation: async (targetId, message, signal) => {
          if (targetId === conversation.id) {
            throw new Error('That is this conversation. Reply to the user instead.');
          }
          const target = await this.load(project.id, targetId).catch(() => undefined);
          if (!target) {
            throw new Error('No conversation of this project has that id. Use list_conversations.');
          }
          // The other conversation works with its own agent and permissions, so the user approves each message.
          const shown = JSON.stringify({ to: target.conversation.title, message }, null, 2);
          if (!(await requestApproval('message_conversation', shown, signal))) {
            throw new Error('The user did not approve this message. It was not sent.');
          }
          const before = target.events.length;
          await this.send(
            project,
            targetId,
            `Message from the conversation "${conversation.title}":\n\n${message}`,
            undefined,
            undefined,
            false,
            [],
          );
          // Stopping this turn stops the wait, not the other conversation.
          const aborted = new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
              resolve();
            });
          });
          await Promise.race([this.whenIdle(targetId), aborted]);
          if (signal.aborted) {
            return 'Stopped waiting. The message was sent.';
          }
          const reply = target.events.slice(before).findLast((event) => event.kind === 'assistant');
          const { status, title } = target.conversation;
          if (status !== 'ready') {
            throw new Error(`The conversation "${title}" did not finish (${status}).`);
          }
          return reply?.kind === 'assistant' ? reply.text : `The conversation "${title}" finished without a reply.`;
        },
        onWatching: () => {
          void writes.then(async () => {
            conversation.unread = true;
            await this.setStatus(item, 'watching');
          });
        },
        requestApproval,
      },
    );
    this.turns.set(conversation.id, {
      done: turn.done,
      stop: () => {
        stopped = true;
        turn.stop();
      },
      steer: turn.steer,
    });

    // The turn runs on after this method returns; its outcome is saved when it ends.
    const settled = turn.done.then(async ({ error, outOfUsage, resetsAt, usage }) => {
      this.turns.delete(conversation.id);
      this.startWaiting();
      if (usage) {
        // One line per request, kept next to the events, to see what a change costs.
        await appendFile(
          join(this.folder(project.id, conversation.id), 'usage.jsonl'),
          `${JSON.stringify({ at: now(), agent: working, account: account?.id, ...usage })}\n`,
        );
      }
      if (error !== undefined && !stopped) {
        record({ kind: 'error', id: newId(), at: now(), message: error });
      }
      await writes;
      const used = conversation.sessions[working];
      if (used) {
        used.seen = item.events.length;
      }
      // After a stop or a failure the queue waits until the user sends a message. A
      // message held for another conversation waits until that one finishes.
      const head = conversation.queue[0];
      const held = head?.after !== undefined && this.turns.has(head.after.conversationId);
      const next = stopped || error !== undefined || held ? undefined : conversation.queue.shift();
      if (next) {
        await this.run(project, item, next.text, next.agent, next.settings, next.attachments ?? []);
        return;
      }
      // The turn is over and the reply waits to be read. A stop is the user's own act.
      conversation.unread = !stopped;
      let status: ConversationStatus = 'ready';
      if (stopped) {
        status = 'stopped';
      } else if (outOfUsage === true) {
        this.exhausted.set(
          accountKey(working, account),
          resetsAt === undefined ? Date.now() + UNKNOWN_RESET_MS : Date.parse(resetsAt),
        );
        const other = project.onLimit === 'move' ? await this.otherAccount(working, account) : undefined;
        const last = item.events.findLast((event) => event.kind === 'user');
        if (other && last?.kind === 'user' && !compact) {
          record({
            kind: 'note',
            id: newId(),
            at: now(),
            text: `Out of usage on ${accountName(account)}. Moved to ${accountName(other.account)}.`,
          });
          await writes;
          await this.run(project, item, last.text, undefined, undefined, last.attachments ?? [], true, other);
          return;
        }
        status = 'out-of-usage';
        conversation.resumeAt = resetsAt;
      } else if (error !== undefined) {
        status = 'failed';
      }
      await this.setStatus(item, status);
      this.armResume(project, item);
      this.releaseIdle(conversation.id);
      await this.releaseHeld(project, conversation.id);
    });
    this.settling.set(conversation.id, settled);
    void settled.finally(() => {
      if (this.settling.get(conversation.id) === settled) {
        this.settling.delete(conversation.id);
      }
    });
  }

  // Sends the messages that idle conversations of the project held for one that
  // just finished its turn.
  private async releaseHeld(project: Project, finishedId: string): Promise<void> {
    for (const other of this.loaded.values()) {
      const head = other.conversation.queue[0];
      if (
        other.conversation.projectId === project.id &&
        head?.after?.conversationId === finishedId &&
        !this.turns.has(other.conversation.id)
      ) {
        other.conversation.queue.shift();
        await this.run(project, other, head.text, head.agent, head.settings, head.attachments ?? []);
      }
    }
  }

  private releaseIdle(conversationId: string): void {
    for (const resolve of this.idleWaiters.get(conversationId) ?? []) {
      resolve();
    }
    this.idleWaiters.delete(conversationId);
  }
}
