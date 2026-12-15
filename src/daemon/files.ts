import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, sep } from 'node:path';

import type { FileEntry, FoundLine, OpenFile, Project } from '../shared/protocol.ts';
import { isMissing } from './store.ts';

// Browsing and editing two trees per project: the files of the project folder,
// and its docs, which are Markdown notes kept with the project's conversations
// so that switching git branches never hides them.

const MAX_EDITABLE_BYTES = 1024 * 1024;
// Folders that hold tooling data, not the user's work. They are left out of the tree.
// Where the paths of archived docs are kept, at the top of the docs.
const ARCHIVED_FILE = '.archived.json';
const HIDDEN = new Set(['.git', 'node_modules', '.versions', '.comments', '.worktrees', ARCHIVED_FILE]);
// Earlier versions kept of a doc that an agent rewrites.
const MAX_VERSIONS = 40;

// Which tree a path is in.
export interface Tree {
  projectId: string;
  doc: boolean;
  root: string;
}

export async function treeFor(dataDir: string, project: Project, doc: boolean): Promise<Tree> {
  if (!doc) {
    return { projectId: project.id, doc, root: project.path };
  }
  const root = join(dataDir, 'projects', project.id, 'docs');
  await mkdir(root, { recursive: true });
  return { projectId: project.id, doc, root };
}

// Turns a path relative to the tree into a real path on disk, and refuses
// anything that ends up outside the tree, through `..` or a symlink.
export async function locate(tree: Tree, relative: string): Promise<string> {
  const root = await realpath(tree.root);
  const wanted = join(root, relative);
  // A file about to be created has no real path yet; its folder decides.
  const existing = await realpath(wanted).catch(async (error: unknown) => {
    if (!isMissing(error)) {
      throw error;
    }
    const folder = await realpath(dirname(wanted)).catch(() => {
      throw new Error('The folder for that path does not exist.');
    });
    return join(folder, wanted.slice(dirname(wanted).length + 1));
  });
  if (existing !== root && !existing.startsWith(root + sep)) {
    throw new Error(tree.doc ? 'That path is outside the docs.' : 'That path is outside the project folder.');
  }
  return existing;
}

// The path on disk of something in a tree, after checking that it is inside the tree.
export async function pathInTree(tree: Tree, relative: string): Promise<string> {
  return locate(tree, relative);
}

// How much Find in project returns and reads.
const MAX_FOUND = 200;
const MAX_FOUND_PER_FILE = 20;
const MAX_FOUND_CHARS = 300;
const MAX_FILES_SEARCHED = 5000;

// The lines of a tree that hold `query`, without case, up to MAX_FOUND of them,
// and whether there were more. A project folder in git is searched with git
// grep, which skips ignored and binary files; docs and other folders are read here.
export async function findInTree(tree: Tree, query: string): Promise<{ lines: Array<FoundLine>; more: boolean }> {
  const found = tree.doc ? undefined : await gitGrep(tree.root, query);
  const lines = found ?? (await walkAndFind(tree.root, query));
  return {
    lines: lines.slice(0, MAX_FOUND).map((line) => ({ ...line, doc: tree.doc, text: line.text.slice(0, MAX_FOUND_CHARS) })),
    more: lines.length > MAX_FOUND,
  };
}

type Hit = Omit<FoundLine, 'doc'>;

// Undefined when the folder is not in a git repository.
async function gitGrep(root: string, query: string): Promise<Array<Hit> | undefined> {
  const child = Bun.spawn(
    [
      'git', 'grep', '-n', '-z', '-I', '-i', '-F', '--untracked', '--exclude-standard',
      '-m', String(MAX_FOUND_PER_FILE), '-e', query, '--', '.', ':(exclude).worktrees',
    ],
    { cwd: root, stdout: 'pipe', stderr: 'ignore' },
  );
  const output = await new Response(child.stdout).text();
  // git grep exits 1 when nothing matches, and 128 outside a repository.
  const code = await child.exited;
  if (code > 1) {
    return undefined;
  }
  return output
    .split('\n')
    .slice(0, MAX_FOUND + 1)
    .flatMap((row) => {
      const [path, line, ...text] = row.split('\0');
      return path && line ? [{ path, line: Number(line), text: text.join('\0').trim() }] : [];
    });
}

async function walkAndFind(root: string, query: string): Promise<Array<Hit>> {
  const wanted = query.toLowerCase();
  const hits: Array<Hit> = [];
  let files = 0;
  async function visit(relative: string): Promise<void> {
    const entries = await readdir(join(root, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (hits.length > MAX_FOUND || files >= MAX_FILES_SEARCHED || HIDDEN.has(entry.name)) {
        continue;
      }
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile()) {
        files += 1;
        const full = join(root, path);
        if ((await stat(full)).size > MAX_EDITABLE_BYTES) {
          continue;
        }
        const content = await readFile(full, 'utf8');
        // A NUL byte marks a binary file.
        if (content.includes('\0')) {
          continue;
        }
        let inFile = 0;
        for (const [index, text] of content.split('\n').entries()) {
          if (inFile < MAX_FOUND_PER_FILE && text.toLowerCase().includes(wanted)) {
            hits.push({ path, line: index + 1, text: text.trim() });
            inFile += 1;
          }
        }
      }
    }
  }
  await visit('');
  return hits;
}

// Archived docs are left out of the docs tree, and so of what agents list.
export async function listFiles(tree: Tree, relative: string): Promise<Array<FileEntry>> {
  const entries = await readdir(await locate(tree, relative), { withFileTypes: true });
  const archived = new Set(tree.doc ? await readArchived(tree) : []);
  return entries
    .filter((entry) => !HIDDEN.has(entry.name))
    .filter((entry) => !archived.has(relative === '' ? entry.name : `${relative}/${entry.name}`))
    .map((entry) => ({ name: entry.name, dir: entry.isDirectory() }))
    .toSorted((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

// Files shown as pictures rather than text.
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.bmp']);

export function isImage(relative: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(relative).toLowerCase());
}

// Pages that can be shown as they would look in a browser.
export function isPage(relative: string): boolean {
  return ['.html', '.htm'].includes(extname(relative).toLowerCase());
}

export async function readTreeFile(tree: Tree, relative: string): Promise<OpenFile> {
  const path = await locate(tree, relative);
  const info = await stat(path);
  if (!info.isFile()) {
    throw new Error('This is a folder.');
  }
  if (isImage(relative)) {
    return { projectId: tree.projectId, doc: tree.doc, path: relative, content: '', mtime: info.mtimeMs, image: true };
  }
  if (info.size > MAX_EDITABLE_BYTES) {
    throw new Error('This file is larger than 1 MB and cannot be opened here.');
  }
  const bytes = await readFile(path);
  if (bytes.includes(0)) {
    throw new Error('This is not a text file.');
  }
  return {
    projectId: tree.projectId,
    doc: tree.doc,
    path: relative,
    content: bytes.toString('utf8'),
    mtime: info.mtimeMs,
  };
}

// Saves a file. `mtime` is the change time the editor last saw; if the file has
// changed on disk since, the save is refused instead of overwriting that change.
export async function writeTreeFile(
  tree: Tree,
  relative: string,
  content: string,
  mtime: number | undefined,
): Promise<OpenFile> {
  const path = await locate(tree, relative);
  const current = await stat(path).catch((error: unknown) => {
    if (!isMissing(error)) {
      throw error;
    }
    return undefined;
  });
  if (mtime === undefined && current) {
    throw new Error('A file with that name already exists.');
  }
  if (mtime !== undefined && current?.mtimeMs !== mtime) {
    throw new Error('This file changed on disk since you opened it. Reopen it before saving.');
  }
  await mkdir(dirname(path), { recursive: true });
  if (tree.doc && current) {
    await keepVersion(tree, relative, await readFile(path, 'utf8'), content);
  }
  await writeFile(path, content);
  return {
    projectId: tree.projectId,
    doc: tree.doc,
    path: relative,
    content,
    mtime: (await stat(path)).mtimeMs,
  };
}

// What agents do with docs. A doc name is a file name ending in .md, directly
// in the docs folder.
// A doc's file from its name, which may name folders first, such as
// "Research/Interviews".
export function docFile(name: string): string {
  const parts = name
    .replaceAll('\\', '/')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length === 0 || parts.some((part) => part.startsWith('.') || part.includes(':'))) {
    throw new Error('Give the doc a name, such as "release plan", or a path such as "Research/Interviews".');
  }
  const clean = parts.join('/');
  return clean.endsWith('.md') ? clean : `${clean}.md`;
}

// The doc that holds the project's instructions. Its content goes to every agent.
export const INSTRUCTIONS_DOC = 'instructions.md';

// True when a doc name an agent gave is the project's instructions.
export function isInstructionsDoc(name: string): boolean {
  return docFile(name) === INSTRUCTIONS_DOC;
}

export async function readInstructions(tree: Tree): Promise<string> {
  return readDoc(tree, INSTRUCTIONS_DOC).catch(() => '');
}

// Every doc that is not archived, with its folders, such as "Research/Interviews.md".
export async function listDocs(tree: Tree, folder = ''): Promise<Array<string>> {
  const names: Array<string> = [];
  for (const entry of await listFiles(tree, folder)) {
    const path = folder === '' ? entry.name : `${folder}/${entry.name}`;
    names.push(...(entry.dir ? await listDocs(tree, path) : [path]));
  }
  return names;
}

export async function readDoc(tree: Tree, name: string): Promise<string> {
  return (await readTreeFile(tree, docFile(name))).content;
}

// Writes a doc for an agent. What the doc held before is kept as a version, so
// the user can get back what an agent replaced.
export async function writeDoc(tree: Tree, name: string, content: string): Promise<string> {
  const file = docFile(name);
  // A doc saved under folders makes them; docFile keeps every part inside the docs.
  await mkdir(dirname(join(tree.root, file)), { recursive: true });
  const path = await locate(tree, file);
  const previous = await readFile(path, 'utf8').catch(() => undefined);
  if (previous !== undefined) {
    await keepVersion(tree, file, previous, content);
  }
  await writeFile(path, content);
  return file;
}

// Keeps what a doc held before it changes, as a version named after the time,
// and drops the oldest beyond MAX_VERSIONS.
async function keepVersion(tree: Tree, relative: string, previous: string, next: string): Promise<void> {
  if (previous === next) {
    return;
  }
  const versions = join(tree.root, '.versions', relative);
  await mkdir(versions, { recursive: true });
  await writeFile(join(versions, `${new Date().toISOString().replaceAll(':', '-')}.md`), previous);
  const kept = (await readdir(versions)).toSorted((a, b) => a.localeCompare(b));
  await Promise.all(
    kept.slice(0, Math.max(0, kept.length - MAX_VERSIONS)).map(async (old) => rm(join(versions, old))),
  );
}

// A version's file name: the time it was replaced, with dashes for colons.
const VERSION_NAME = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2}(?:\.\d+)?Z)\.md$/;

// The earlier versions of a doc, newest first, each with the time it was replaced.
export async function listVersions(tree: Tree, relative: string): Promise<Array<{ id: string; at: string }>> {
  await locate(tree, relative);
  const names = await readdir(join(tree.root, '.versions', relative)).catch((error: unknown) => {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  });
  return names
    .flatMap((name) => {
      const parts = VERSION_NAME.exec(name);
      return parts ? [{ id: name, at: `${parts[1]}:${parts[2]}:${parts[3]}` }] : [];
    })
    .toSorted((left, right) => right.id.localeCompare(left.id));
}

export async function readVersion(tree: Tree, relative: string, id: string): Promise<string> {
  await locate(tree, relative);
  if (!VERSION_NAME.test(id)) {
    throw new Error('That version does not exist.');
  }
  return readFile(join(tree.root, '.versions', relative, id), 'utf8').catch(() => {
    throw new Error('That version does not exist.');
  });
}

// Creating, renaming, duplicating and deleting files and folders of a tree.
// None of them ever replaces something that exists.

const MAX_NAME = 180;
const BAD_NAME = /[\\/<>:"|?*]/;

function checkName(name: string): string {
  const clean = name.trim();
  if (clean === '' || clean === '.' || clean === '..' || BAD_NAME.test(clean)) {
    throw new Error(String.raw`Names can't be . or .., or have / \ < > : " | ? or * in them.`);
  }
  if (clean.length > MAX_NAME) {
    throw new Error(`Names can be up to ${MAX_NAME} characters.`);
  }
  return clean;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

// Folders that hold a git repository, or the project's own data, are left alone.
async function checkChangeable(tree: Tree, path: string): Promise<void> {
  if (path === (await realpath(tree.root))) {
    throw new Error('The top of the tree cannot be changed.');
  }
  if (!tree.doc && (basename(path) === '.git' || (await exists(join(path, '.git'))))) {
    throw new Error('This folder has a Git repository in it, so Files can\'t rename or delete it.');
  }
}

// A doc's earlier versions and comments, which follow it when it is renamed
// and go with it when it is deleted.
// What belongs to a doc, or to the docs in a folder, apart from the files:
// versions, comment threads and the archived mark. They follow a rename or a
// move to `to`, and go with a delete when `to` is left out.
async function moveDocCompanions(tree: Tree, from: string, to: string | undefined): Promise<void> {
  const companions = (relative: string) => [
    join(tree.root, '.versions', relative),
    join(tree.root, '.comments', `${relative}.json`),
    join(tree.root, '.comments', relative),
  ];
  const next = to === undefined ? undefined : companions(to);
  for (const [index, old] of companions(from).entries()) {
    const renamed = next?.[index];
    if (renamed === undefined) {
      await rm(old, { recursive: true, force: true });
    } else if (await exists(old)) {
      await mkdir(dirname(renamed), { recursive: true });
      await rename(old, renamed);
    }
  }
  const inside = (path: string) => path === from || path.startsWith(`${from}/`);
  await changeArchived(tree, (archived) =>
    archived.some(inside)
      ? archived.flatMap((path) => {
          if (!inside(path)) {
            return [path];
          }
          return to === undefined ? [] : [to + path.slice(from.length)];
        })
      : undefined,
  );
}

// Creates an empty file, or a folder, named `name` in `folder`. Resolves with its path.
export async function createEntry(tree: Tree, folder: string, name: string, kind: 'file' | 'folder'): Promise<string> {
  let clean = checkName(name);
  if (tree.doc && kind === 'file' && !clean.endsWith('.md')) {
    clean = `${clean}.md`;
  }
  const relative = folder === '' ? clean : `${folder}/${clean}`;
  const parent = await locate(tree, folder).catch(() => {
    throw new Error('The destination folder does not exist.');
  });
  if (!(await stat(parent).then((info) => info.isDirectory(), () => false))) {
    throw new Error('The destination folder does not exist.');
  }
  const path = await locate(tree, relative);
  if (await exists(path)) {
    throw new Error('A file or folder with this name already exists.');
  }
  if (kind === 'folder') {
    await mkdir(path);
  } else {
    // A new doc starts with its title.
    const start = tree.doc ? `# ${clean.replace(/\.md$/, '')}\n` : clean.endsWith('.json') ? '{}\n' : '';
    await writeFile(path, start, { flag: 'wx' });
  }
  return relative;
}

// Renames a file or folder in its own folder. Resolves with the new path.
export async function renameEntry(tree: Tree, relative: string, name: string): Promise<string> {
  const from = await locate(tree, relative);
  await checkChangeable(tree, from);
  const isFile = (await stat(from)).isFile();
  let clean = checkName(name);
  if (tree.doc && isFile && !clean.endsWith('.md')) {
    clean = `${clean}.md`;
  }
  const folder = dirname(relative) === '.' ? '' : dirname(relative);
  const next = folder === '' ? clean : `${folder}/${clean}`;
  if (next === relative) {
    return relative;
  }
  const to = await locate(tree, next);
  // A change of case only is the same file on some systems, so it is allowed.
  if (to.toLowerCase() !== from.toLowerCase() && (await exists(to))) {
    throw new Error('A file or folder with this name already exists.');
  }
  await rename(from, to);
  if (tree.doc) {
    await moveDocCompanions(tree, relative, next);
  }
  return next;
}

// Moves a file or folder into another folder of the same tree, '' for the
// top. Never replaces. Resolves with its new path.
export async function moveEntry(tree: Tree, relative: string, folder: string): Promise<string> {
  const from = await locate(tree, relative);
  await checkChangeable(tree, from);
  const next = folder === '' ? basename(relative) : `${folder}/${basename(relative)}`;
  if (next === relative) {
    return relative;
  }
  if (folder === relative || folder.startsWith(`${relative}/`)) {
    throw new Error('A folder cannot go inside itself.');
  }
  const target = await locate(tree, folder);
  if (!(await stat(target).then((info) => info.isDirectory(), () => false))) {
    throw new Error('The destination folder does not exist.');
  }
  const to = await locate(tree, next);
  if (await exists(to)) {
    throw new Error(`There is already something named ${basename(relative)} there.`);
  }
  await rename(from, to);
  if (tree.doc) {
    await moveDocCompanions(tree, relative, next);
  }
  return next;
}

// Copies a file beside itself: "notes copy.txt", then "notes copy 2.txt", and
// for a doc "plan (copy).md", then "plan (copy 2).md". A copied doc starts
// without versions or comments. Resolves with the copy's path.
export async function duplicateEntry(tree: Tree, relative: string): Promise<string> {
  const from = await locate(tree, relative);
  if (!(await stat(from)).isFile()) {
    throw new Error('Only a file can be duplicated.');
  }
  const extension = extname(relative);
  const stem = relative.slice(0, relative.length - extension.length);
  for (let count = 1; count < 1000; count += 1) {
    const number = count === 1 ? '' : ` ${count}`;
    const next = tree.doc ? `${stem} (copy${number})${extension}` : `${stem} copy${number}${extension}`;
    const to = await locate(tree, next);
    if (!(await exists(to))) {
      await copyFile(from, to);
      return next;
    }
  }
  throw new Error('Too many copies of this file already exist.');
}

// Deletes a file or folder for good, with a doc's versions and comments.
export async function deleteEntry(tree: Tree, relative: string): Promise<void> {
  const path = await locate(tree, relative);
  await checkChangeable(tree, path);
  await rm(path, { recursive: true });
  if (tree.doc) {
    await moveDocCompanions(tree, relative, undefined);
  }
}

// Archived docs: kept, readable and restorable, but out of the docs tree and
// of what agents list. Their paths are kept in ARCHIVED_FILE.
// The archived docs whose path or text holds the query, case ignored. A doc
// that cannot be read as text matches on its path only.
export async function searchArchived(tree: Tree, query: string): Promise<Array<string>> {
  const wanted = query.trim().toLowerCase();
  const archived = await readArchived(tree);
  const hits = await Promise.all(
    archived.map(async (path) => {
      if (path.toLowerCase().includes(wanted)) {
        return true;
      }
      const text = await readTreeFile(tree, path).then(
        (file) => file.content,
        () => '',
      );
      return text.toLowerCase().includes(wanted);
    }),
  );
  return archived.filter((_path, index) => hits[index]);
}

export async function readArchived(tree: Tree): Promise<Array<string>> {
  try {
    const paths: unknown = JSON.parse(await readFile(join(tree.root, ARCHIVED_FILE), 'utf8'));
    return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

// Changes to each archive list, one after another, so two at once do not
// lose one of them.
const archiveChanges = new Map<string, Promise<void>>();

// Rewrites the archive list with what `change` makes of it; undefined leaves it as is.
async function changeArchived(
  tree: Tree,
  change: (paths: Array<string>) => Array<string> | undefined,
): Promise<void> {
  const file = join(tree.root, ARCHIVED_FILE);
  const next = (archiveChanges.get(file) ?? Promise.resolve()).then(async () => {
    const paths = change(await readArchived(tree));
    if (paths !== undefined) {
      await writeFile(file, `${JSON.stringify(paths, null, 2)}\n`);
    }
  });
  archiveChanges.set(file, next.catch(() => undefined));
  await next;
}

export async function setArchived(tree: Tree, relative: string, archived: boolean): Promise<void> {
  if (!tree.doc) {
    throw new Error('Only docs can be archived.');
  }
  const path = await locate(tree, relative);
  if (!(await stat(path).then((info) => info.isFile(), () => false))) {
    throw new Error('Only a doc can be archived.');
  }
  await changeArchived(tree, (all) => {
    const paths = all.filter((each) => each !== relative);
    return archived ? [...paths, relative] : paths;
  });
}

// Every folder of the docs, for moving a doc into one.
export async function docFolders(tree: Tree): Promise<Array<string>> {
  const folders: Array<string> = [];
  async function visit(relative: string): Promise<void> {
    const entries = await readdir(join(tree.root, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && !HIDDEN.has(entry.name)) {
        const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
        folders.push(path);
        await visit(path);
      }
    }
  }
  await visit('');
  return folders.toSorted((a, b) => a.localeCompare(b));
}

// Copies a file dropped in from the computer into `folder`. Never replaces one.
export async function uploadEntry(tree: Tree, folder: string, name: string, bytes: Uint8Array): Promise<string> {
  const clean = checkName(name);
  const relative = folder === '' ? clean : `${folder}/${clean}`;
  const parent = await locate(tree, folder);
  if (!(await stat(parent).then((info) => info.isDirectory(), () => false))) {
    throw new Error('The destination folder does not exist.');
  }
  const path = await locate(tree, relative);
  await writeFile(path, bytes, { flag: 'wx' }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error(`A file named ${clean} already exists. The existing file was kept.`);
    }
    throw error;
  });
  return relative;
}

// Previews: a tree's files served over HTTP, for images and HTML pages, under
// a random token a client gets only by opening a file over the websocket.
const previewTokens = new Map<string, Tree>();

function previewToken(tree: Tree): string {
  for (const [token, known] of previewTokens) {
    if (known.root === tree.root) {
      return token;
    }
  }
  const token = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  previewTokens.set(token, tree);
  return token;
}

// Adds where to see an image or a page to an opened file.
export function withPreview(tree: Tree, file: OpenFile): OpenFile {
  if (!file.image && !isPage(file.path)) {
    return file;
  }
  const path = file.path.split('/').map(encodeURIComponent).join('/');
  return { ...file, preview: `/preview/${previewToken(tree)}/${path}` };
}

const PREVIEW_PATH = /^\/preview\/([0-9a-f]{64})\/(.+)$/;

// Answers GET /preview/<token>/<path>, or undefined for any other request.
// The sandbox policy gives a page an origin of its own, so its scripts cannot
// talk to the daemon as one of its clients.
export async function servePreview(pathname: string): Promise<Response | undefined> {
  const match = PREVIEW_PATH.exec(pathname);
  if (!match) {
    return undefined;
  }
  const tree = previewTokens.get(match[1] ?? '');
  if (!tree) {
    return new Response('Not found', { status: 404 });
  }
  try {
    const path = await locate(tree, decodeURIComponent(match[2] ?? ''));
    if (!(await stat(path)).isFile()) {
      return new Response('Not found', { status: 404 });
    }
    return new Response(Bun.file(path), {
      headers: {
        'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

// Runs a command without waiting for the app it starts. Resolves with whether it started and exited cleanly.
async function launch(command: Array<string>): Promise<boolean> {
  try {
    const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

// Opens a file or folder of a tree with the system's own app for it, or shows
// it in the file manager. Only for a client on this computer.
export async function reveal(tree: Tree, relative: string, how: 'open' | 'show'): Promise<void> {
  const path = await locate(tree, relative);
  const info = await stat(path).catch(() => {
    throw new Error('That file or folder no longer exists.');
  });
  const folder = info.isDirectory();
  let started: boolean;
  if (process.platform === 'darwin') {
    started = await launch(how === 'open' || folder ? ['open', path] : ['open', '-R', path]);
  } else if (process.platform === 'win32') {
    started = await launch(how === 'open' || folder ? ['explorer', path] : ['explorer', `/select,${path}`]);
  } else if (how === 'open' || folder) {
    started = await launch(['xdg-open', path]);
  } else {
    // A file manager that knows the freedesktop interface selects the file;
    // otherwise its folder opens.
    started =
      (await launch([
        'gdbus', 'call', '--session', '--dest', 'org.freedesktop.FileManager1',
        '--object-path', '/org/freedesktop/FileManager1', '--method', 'org.freedesktop.FileManager1.ShowItems',
        `['${Bun.pathToFileURL(path).href.replaceAll("'", '%27')}']`, '',
      ])) || (await launch(['xdg-open', dirname(path)]));
  }
  if (!started && process.platform !== 'win32') {
    throw new Error('No app on this computer could open it.');
  }
}
