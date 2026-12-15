import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { z } from 'zod';

import { ProjectSchema } from '../shared/protocol.ts';
import type { AgentId, Pin, Project } from '../shared/protocol.ts';

export function dataDir(): string {
  const override = process.env['ENDJOY_DATA_DIR'];
  if (override) {
    return override;
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'endjoy');
  }
  if (process.platform === 'win32') {
    return join(process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'endjoy');
  }
  return join(process.env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share'), 'endjoy');
}

// Writes of each file still running, so a new write of the same file waits for them.
const pendingWrites = new Map<string, Promise<void>>();

// Replaces a file whole or not at all. The content goes to a temporary file that
// is then renamed over the old one, so a crash cannot leave it half written, and
// writes of the same file run one after another, so two at once cannot mix.
export async function writeFileWhole(path: string, content: string, mode?: number): Promise<void> {
  const write = async () => {
    const temporary = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temporary, content, mode === undefined ? {} : { mode });
    await rename(temporary, path);
  };
  const next = (pendingWrites.get(path) ?? Promise.resolve()).then(write, write);
  pendingWrites.set(path, next);
  try {
    await next;
  } finally {
    if (pendingWrites.get(path) === next) {
      pendingWrites.delete(path);
    }
  }
}

// True for the error Node raises when a file or folder does not exist.
export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

// The saved project list. Records of a project (conversations, docs) will live
// in their own folder per project id, so removing a project here never deletes them.
export class ProjectStore {
  private readonly file: string;
  private projects: Array<Project> = [];

  constructor(dir: string) {
    this.file = join(dir, 'projects.json');
  }

  async load(): Promise<void> {
    try {
      this.projects = z.array(ProjectSchema).parse(JSON.parse(await readFile(this.file, 'utf8')));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }

  list(): Array<Project> {
    return this.projects;
  }

  async add(typed: string, create = false): Promise<void> {
    const path = expandHome(typed).replace(/(?<=.)\/+$/u, '');
    if (!isAbsolute(path)) {
      throw new Error('Enter the full path of a folder, starting from the root.');
    }
    if (create && (await folderState(path)).canCreate) {
      await mkdir(path);
    }
    const info = await stat(path).catch(() => undefined);
    if (!info?.isDirectory()) {
      throw new Error(`No folder at ${path}`);
    }
    if (this.projects.some((project) => project.path === path)) {
      throw new Error('That folder is already a project.');
    }
    const name = basename(path) || path;
    const slug = name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-') || 'project';
    this.projects = [
      ...this.projects,
      {
        id: `${slug}-${randomBytes(3).toString('hex')}`,
        name,
        path,
        addedAt: new Date().toISOString(),
        accounts: {},
        onLimit: 'move',
        pins: [],
      },
    ];
    await this.save();
  }

  // Sets the saved account an agent uses for new sessions here, or the default sign-in for undefined.
  async setAccount(projectId: string, agent: AgentId, accountId: string | undefined): Promise<void> {
    this.projects = this.projects.map((project) =>
      project.id === projectId ? { ...project, accounts: { ...project.accounts, [agent]: accountId } } : project,
    );
    await this.save();
  }

  async setOnLimit(projectId: string, onLimit: Project['onLimit']): Promise<void> {
    this.projects = this.projects.map((project) => (project.id === projectId ? { ...project, onLimit } : project));
    await this.save();
  }

  async setPins(projectId: string, change: (pins: Array<Pin>) => Array<Pin>): Promise<void> {
    this.projects = this.projects.map((project) =>
      project.id === projectId ? { ...project, pins: change(project.pins) } : project,
    );
    await this.save();
  }

  // Drops a removed account from every project, so they fall back to the default sign-in.
  async forgetAccount(accountId: string): Promise<void> {
    this.projects = this.projects.map((project) => ({
      ...project,
      accounts: Object.fromEntries(Object.entries(project.accounts).filter(([, id]) => id !== accountId)),
    }));
    await this.save();
  }

  async remove(projectId: string): Promise<void> {
    this.projects = this.projects.filter((project) => project.id !== projectId);
    await this.save();
  }

  private async save(): Promise<void> {
    await mkdir(join(this.file, '..'), { recursive: true });
    await writeFileWhole(this.file, `${JSON.stringify(this.projects, null, 2)}\n`);
  }
}

// A path typed with ~ for the home folder, made full.
export function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

// Folders that complete a path being typed: the folders inside it when it ends
// with a slash, or else those next to it whose names start with its last part.
// Hidden folders show only once their name starts being typed with a dot.
export async function suggestFolders(typed: string): Promise<Array<string>> {
  const path = expandHome(typed.trim());
  if (!isAbsolute(path)) {
    return [];
  }
  const parent = path.endsWith('/') ? path : dirname(path);
  const start = path.endsWith('/') ? '' : basename(path);
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(start) && (start.startsWith('.') || !entry.name.startsWith('.')))
    .map((entry) => join(parent, entry.name))
    .toSorted()
    .slice(0, 200);
}

async function isFolder(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() === true;
}

// Whether a typed path is a folder, or could be made into one because the
// folder above it exists.
export async function folderState(typed: string): Promise<{ exists: boolean; canCreate: boolean }> {
  const path = expandHome(typed.trim()).replace(/(?<=.)\/+$/u, '');
  if (!isAbsolute(path)) {
    return { exists: false, canCreate: false };
  }
  if (await isFolder(path)) {
    return { exists: true, canCreate: false };
  }
  const taken = (await stat(path).catch(() => undefined)) !== undefined;
  return { exists: false, canCreate: !taken && (await isFolder(dirname(path))) };
}
