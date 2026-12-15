import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import type { Project, ToolInfo } from '../shared/protocol.ts';
import { isMissing, writeFileWhole } from './store.ts';

// The folder of a project that holds its tools, one folder each.
export const TOOLS_FOLDER = 'endjoy-tools';
export const TOOL_MANIFEST = 'tool.json';
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// A tool's server stops this long after nothing showed the tool.
const IDLE_MS = 10 * 60_000;
// How long a server has to start answering.
const START_MS = 40_000;
// What is kept of a server's output, for the reason it stopped.
const MAX_OUTPUT = 16 * 1024;
const FIRST_PORT = 47_100;

const ManifestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(300).default(''),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  // The page, inside the tool's folder. Without a server, endjoy serves it.
  page: z.string().default('index.html'),
  // The program that serves the tool while it is open, as a command and its
  // arguments, run in the tool's folder. It must listen on 127.0.0.1 at the
  // port given in the PORT variable.
  server: z.array(z.string().min(1)).min(1).optional(),
});
type Manifest = z.infer<typeof ManifestSchema>;

interface Running {
  child: ChildProcess;
  port: number;
  state: 'starting' | 'running';
  output: string;
  timer: ReturnType<typeof setTimeout>;
  // Set when endjoy ends it: why, and whether that counts as a failure.
  ending: Ended | undefined;
  exited: Promise<void>;
}

// What a stopped tool last said: why it stopped, with the end of its output.
interface Ended {
  state: 'stopped' | 'failed';
  message: string;
  // The end of what it printed in its last run.
  output?: string;
}

function key(projectId: string, slug: string): string {
  return `${projectId}/${slug}`;
}

// Whether something listens on this port on every network rather than only here.
async function listensEverywhere(port: number): Promise<boolean> {
  const child = Bun.spawn(['ss', '-Htln'], { stdout: 'pipe', stderr: 'ignore' });
  const output = await new Response(child.stdout).text().catch(() => '');
  return output.split('\n').some((line) => {
    const local = line.split(/\s+/)[3] ?? '';
    return local.endsWith(`:${String(port)}`) && /^(?:0\.0\.0\.0|\*|\[::\]):/.test(local);
  });
}

async function answers(port: number): Promise<boolean> {
  return fetch(`http://127.0.0.1:${String(port)}/`, { signal: AbortSignal.timeout(1000) }).then(
    () => true,
    () => false,
  );
}

function lastLines(output: string): string {
  return output.trim().split('\n').slice(-5).join('\n');
}

// The tools agents built in each project: folders under endjoy-tools with a
// tool.json. A tool with a server is started when opened, on a port of its own
// that stays the same every run, and stopped after ten minutes unseen.
export class ProjectTools {
  private readonly portsFile: string;
  private readonly changed: (projectId: string) => void;
  private readonly running = new Map<string, Running>();
  private readonly ended = new Map<string, Ended>();
  private ports: Record<string, number> | undefined;

  constructor(dataDir: string, changed: (projectId: string) => void) {
    this.portsFile = join(dataDir, 'tool-ports.json');
    this.changed = changed;
  }

  private async port(projectId: string, slug: string): Promise<number> {
    if (this.ports === undefined) {
      this.ports = await readFile(this.portsFile, 'utf8').then(
        (text): Record<string, number> => z.record(z.string(), z.number()).parse(JSON.parse(text)),
        (error: unknown) => {
          if (isMissing(error)) {
            return {};
          }
          throw error;
        },
      );
    }
    const known = this.ports[key(projectId, slug)];
    if (known !== undefined) {
      return known;
    }
    const taken = new Set(Object.values(this.ports));
    let port = FIRST_PORT;
    while (taken.has(port)) {
      port += 1;
    }
    this.ports[key(projectId, slug)] = port;
    await writeFileWhole(this.portsFile, `${JSON.stringify(this.ports, null, 2)}\n`);
    return port;
  }

  private async manifest(project: Project, slug: string): Promise<Manifest> {
    if (!SLUG.test(slug)) {
      throw new Error('Rename this folder to lowercase letters, numbers and dashes, such as cli-updater, so endjoy can open it.');
    }
    let text: string;
    try {
      text = await readFile(join(project.path, TOOLS_FOLDER, slug, TOOL_MANIFEST), 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        throw new Error(`Add a ${TOOL_MANIFEST} to this folder so endjoy can open it.`, { cause: error });
      }
      throw error;
    }
    const parsed = ManifestSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      throw new Error(`${TOOL_MANIFEST} is not valid: ${parsed.error.issues[0]?.message ?? 'unknown problem'}.`);
    }
    return parsed.data;
  }

  async list(project: Project): Promise<Array<ToolInfo>> {
    const folder = join(project.path, TOOLS_FOLDER);
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    const tools = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(async (entry): Promise<ToolInfo> => {
          const slug = entry.name;
          try {
            return await this.info(project, slug, await this.manifest(project, slug));
          } catch (error) {
            return {
              slug,
              name: slug,
              description: '',
              state: 'broken',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }),
    );
    return tools.toSorted((left, right) => left.name.localeCompare(right.name));
  }

  private async info(project: Project, slug: string, manifest: Manifest): Promise<ToolInfo> {
    const base = { slug, name: manifest.name, description: manifest.description, color: manifest.color };
    if (manifest.server === undefined) {
      const page = join(project.path, TOOLS_FOLDER, slug, manifest.page);
      const exists = await stat(page).then(
        (info) => info.isFile(),
        () => false,
      );
      return exists
        ? { ...base, state: 'page', page: `${TOOLS_FOLDER}/${slug}/${manifest.page}` }
        : { ...base, state: 'broken', message: `Its page ${manifest.page} is missing.` };
    }
    const running = this.running.get(key(project.id, slug));
    if (running !== undefined) {
      return { ...base, state: running.state, address: `http://localhost:${String(running.port)}` };
    }
    const ended = this.ended.get(key(project.id, slug));
    return { ...base, state: ended?.state ?? 'stopped', message: ended?.message };
  }

  // Starts in progress, so a second request for the same tool waits for the
  // first instead of starting a second server on the same port.
  private readonly starts = new Map<string, Promise<ToolInfo>>();

  // Starts a tool's server unless it runs already, and resolves once it
  // answers or failed. A page-only tool has nothing to start.
  async start(project: Project, slug: string): Promise<ToolInfo> {
    const id = key(project.id, slug);
    const pending = this.starts.get(id);
    if (pending !== undefined) {
      return pending;
    }
    const started = this.startOnce(project, slug).finally(() => {
      this.starts.delete(id);
    });
    this.starts.set(id, started);
    return started;
  }

  private async startOnce(project: Project, slug: string): Promise<ToolInfo> {
    const manifest = await this.manifest(project, slug);
    const id = key(project.id, slug);
    const current = this.running.get(id);
    if (manifest.server === undefined || current !== undefined) {
      this.seen(project.id, slug);
      return this.info(project, slug, manifest);
    }
    const port = await this.port(project.id, slug);
    if (await answers(port)) {
      throw new Error(`Something else already answers on port ${String(port)}, the port of ${manifest.name}.`);
    }
    const [command = '', ...args] = manifest.server;
    const child = spawn(command, args, {
      cwd: join(project.path, TOOLS_FOLDER, slug),
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so Stop also ends what it started.
      detached: true,
    });
    const running: Running = {
      child,
      port,
      state: 'starting',
      output: '',
      timer: setTimeout(() => undefined, 0),
      ending: undefined,
      exited: Promise.resolve(),
    };
    const keep = (chunk: Buffer) => {
      running.output = (running.output + chunk.toString()).slice(-MAX_OUTPUT);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const exited = new Promise<void>((resolve) => {
      const end = (problem?: string) => {
        if (this.running.get(id) === running) {
          this.running.delete(id);
        }
        clearTimeout(running.timer);
        const reason =
          problem ??
          (running.state === 'starting' ? `${manifest.name} stopped while starting.` : `${manifest.name} stopped.`);
        this.ended.set(id, {
          ...(running.ending ?? {
            state: 'failed',
            message: [reason, lastLines(running.output)].filter((part) => part !== '').join('\n'),
          }),
          output: running.output,
        });
        this.changed(project.id);
        resolve();
      };
      child.on('error', (error) => {
        end(`${manifest.name} couldn't start: ${error.message}`);
      });
      child.on('exit', () => {
        end();
      });
    });
    running.exited = exited;
    this.running.set(id, running);
    this.ended.delete(id);
    this.seen(project.id, slug);
    this.changed(project.id);
    const deadline = Date.now() + START_MS;
    while (this.running.get(id) === running && Date.now() < deadline && !(await answers(port))) {
      await Bun.sleep(400);
    }
    if (this.running.get(id) === running) {
      if (running.state === 'starting' && !(await answers(port))) {
        this.stopWith(project.id, slug, `${manifest.name} did not answer on port ${String(port)} within 40 seconds.`, true);
        await exited;
      } else if (await listensEverywhere(port)) {
        this.stopWith(
          project.id,
          slug,
          `${manifest.name} listens on every network. A tool must listen only on this computer: 127.0.0.1, the HOST it is given.`,
          true,
        );
        await exited;
      } else {
        running.state = 'running';
        this.changed(project.id);
      }
    }
    return this.info(project, slug, manifest);
  }

  // Ends a tool's server and everything it started. A failure shows as one.
  private stopWith(projectId: string, slug: string, message: string, failure = false): void {
    const running = this.running.get(key(projectId, slug));
    if (running === undefined) {
      return;
    }
    running.ending = { state: failure ? 'failed' : 'stopped', message };
    const pid = running.child.pid;
    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        running.child.kill('SIGTERM');
      }
    }
  }

  stop(projectId: string, slug: string): void {
    this.stopWith(projectId, slug, 'Stopped.');
  }

  // Stops a tool's server, waits for it to end, and starts it again.
  async restart(project: Project, slug: string): Promise<ToolInfo> {
    const running = this.running.get(key(project.id, slug));
    if (running !== undefined) {
      this.stop(project.id, slug);
      await running.exited;
    }
    return this.start(project, slug);
  }

  // How a tool is doing, in words for an agent.
  static describe(tool: ToolInfo): string {
    switch (tool.state) {
      case 'page':
        return `${tool.name} has no server; endjoy serves its page. The user can open it from Tools.`;
      case 'running':
        return `${tool.name} runs at ${tool.address ?? 'its port'}. The user can open it from Tools.`;
      case 'starting':
        return `${tool.name} is still starting.`;
      case 'stopped':
      case 'failed':
      case 'broken':
        return `${tool.name} is not running. ${tool.message ?? ''}`.trim();
    }
  }

  // Something shows the tool: its idle clock starts again.
  seen(projectId: string, slug: string): void {
    const running = this.running.get(key(projectId, slug));
    if (running === undefined) {
      return;
    }
    clearTimeout(running.timer);
    running.timer = setTimeout(() => {
      this.stopWith(projectId, slug, 'Stopped after 10 minutes unseen.');
    }, IDLE_MS);
  }

  // What a tool's server printed in its latest run, the last 16 KB of it.
  output(projectId: string, slug: string): string {
    const id = key(projectId, slug);
    return this.running.get(id)?.output ?? this.ended.get(id)?.output ?? '';
  }

  // Whether a running tool of the project serves this address.
  serves(projectId: string, address: string): boolean {
    return [...this.running.entries()].some(
      ([id, running]) => id.startsWith(`${projectId}/`) && address === `http://localhost:${String(running.port)}`,
    );
  }

  // Ends every tool's server, when the daemon stops.
  stopAll(): void {
    for (const id of this.running.keys()) {
      const [projectId = '', slug = ''] = id.split('/');
      this.stop(projectId, slug);
    }
  }
}
