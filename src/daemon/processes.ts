import { readFile, readlink, stat } from 'node:fs/promises';
import { sep } from 'node:path';

import type { ProcessInfo, ProcessOutput, Project } from '../shared/protocol.ts';
import { newId, now } from './turn.ts';

// Long-running processes that agents started and registered. The list lives in
// memory: after the daemon restarts, agents register again what still matters.
//
// Finding a process's children and listening ports reads /proc and runs `ss`,
// so this works on Linux only for now. Elsewhere a process is listed without
// addresses and Stop ends just the registered process.

interface Registered {
  id: string;
  projectId: string;
  conversationId: string;
  pid: number;
  command: string;
  startedAt: string;
  log: string | undefined;
}

// How much of the end of an output file is shown.
const OUTPUT_TAIL_BYTES = 64 * 1024;

// The regular file a process writes its output to, read from where its standard
// output (or else its standard error) points. A terminal, pipe or deleted file
// cannot be read back, so those give undefined.
async function outputFile(pid: number): Promise<string | undefined> {
  for (const fd of [1, 2]) {
    const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
    if (!target.startsWith('/') || target.startsWith('/dev/') || target.endsWith(' (deleted)')) {
      continue;
    }
    if ((await stat(target).catch(() => undefined))?.isFile() === true) {
      return target;
    }
  }
  return undefined;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The process and everything it started, since a dev server often runs as a
// child of the command the agent typed.
async function tree(pid: number): Promise<Array<number>> {
  const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '');
  const nested = await Promise.all(
    children
      .split(' ')
      .filter((entry) => entry !== '')
      .map(async (entry) => tree(Number(entry))),
  );
  return [pid, ...nested.flat()];
}

async function addressesOf(pids: Array<number>): Promise<Array<string>> {
  const child = Bun.spawn(['ss', '-Htlnp'], { stdout: 'pipe', stderr: 'ignore' });
  const output = await new Response(child.stdout).text().catch(() => '');
  const ports = new Set<string>();
  for (const line of output.split('\n')) {
    // A line holds the local address in column 4 and `pid=<n>` for each owner.
    const owners = [...line.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1]));
    const port = line.split(/\s+/)[3]?.split(':').at(-1);
    if (port !== undefined && owners.some((owner) => pids.includes(owner))) {
      ports.add(port);
    }
  }
  return [...ports].toSorted().map((port) => `http://localhost:${port}`);
}

export class Processes {
  private readonly registered = new Map<string, Registered>();
  private readonly changed: (projectId: string) => void;

  constructor(changed: (projectId: string) => void) {
    this.changed = changed;
  }

  // Called for an agent. The process must be running from inside the project, so
  // an agent cannot put some unrelated process of the user on the list.
  async register(project: Project, conversationId: string, pid: number, command: string): Promise<void> {
    if (!isAlive(pid)) {
      throw new Error(`No process with PID ${pid} is running.`);
    }
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
    if (cwd !== undefined && cwd !== project.path && !cwd.startsWith(project.path + sep)) {
      throw new Error('That process does not run inside this project folder.');
    }
    const id = newId();
    const log = await outputFile(pid);
    this.registered.set(id, { id, projectId: project.id, conversationId, pid, command, startedAt: now(), log });
    this.changed(project.id);
  }

  async list(projectId: string): Promise<Array<ProcessInfo>> {
    const mine = [...this.registered.values()].filter((entry) => entry.projectId === projectId);
    return Promise.all(
      mine.map(async (entry) => {
        const alive = isAlive(entry.pid);
        return { ...entry, alive, addresses: alive ? await addressesOf(await tree(entry.pid)) : [] };
      }),
    );
  }

  // The end of a registered process's output file. It stays readable after the
  // process ends, until the entry is removed.
  async output(projectId: string, processId: string): Promise<ProcessOutput> {
    const entry = this.registered.get(processId);
    if (entry?.projectId !== projectId) {
      throw new Error('That process is no longer listed.');
    }
    if (entry.log === undefined) {
      throw new Error('This process does not write its output to a file, so endjoy cannot show it.');
    }
    const file = Bun.file(entry.log);
    const size = file.size;
    const start = Math.max(0, size - OUTPUT_TAIL_BYTES);
    return { processId, path: entry.log, text: await file.slice(start).text(), truncated: start > 0 };
  }

  // Ends a registered process and what it started, then drops it from the list.
  // Stops every process a conversation started.
  async stopOf(conversationId: string): Promise<void> {
    const mine = [...this.registered.values()].filter((entry) => entry.conversationId === conversationId);
    await Promise.all(mine.map(async (entry) => this.stop(entry.id)));
  }

  async stop(processId: string): Promise<void> {
    const entry = this.registered.get(processId);
    if (!entry) {
      return;
    }
    for (const pid of (await tree(entry.pid)).toReversed()) {
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
    }
    this.registered.delete(processId);
    this.changed(entry.projectId);
  }
}
