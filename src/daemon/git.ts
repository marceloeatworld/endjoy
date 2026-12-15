import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

import type { GitDiff, GitStatus, Project } from '../shared/protocol.ts';

// The git state of a project folder. The functions that change something
// (switch, pull, push, worktrees) leave the decision to git: none forces anything,
// so none can discard commits or uncommitted work.

const MAX_DIFF_CHARS = 200_000;

async function git(cwd: string, args: Array<string>): Promise<{ ok: boolean; output: string }> {
  // quotepath=false keeps file names with accents readable instead of escaped.
  const child = Bun.spawn(['git', '-c', 'core.quotepath=false', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const output = await new Response(child.stdout).text();
  return { ok: (await child.exited) === 0, output };
}

function kindOf(code: string): GitStatus['changes'][number]['kind'] {
  if (code === '??' || code.includes('A')) {
    return 'new';
  }
  if (code.includes('D')) {
    return 'deleted';
  }
  return code.includes('R') ? 'renamed' : 'modified';
}

export async function gitStatus(project: Project): Promise<GitStatus> {
  // -z separates entries with a NUL character and never quotes a file name.
  const status = await git(project.path, ['status', '--porcelain=v1', '--branch', '-z']);
  if (!status.ok) {
    return {
      projectId: project.id,
      repo: false,
      branch: '',
      branches: [],
      worktrees: [],
      upstream: '',
      ahead: 0,
      behind: 0,
      changes: [],
      commits: [],
    };
  }
  const [head = '', ...entries] = status.output.split('\0').filter((entry) => entry !== '');
  // The first entry reads "## main...origin/main [ahead 1]", or "## No commits yet on main".
  const branch = head.replace(/^## (No commits yet on )?/, '').split('...')[0] ?? '';
  const upstream = /\.\.\.(\S+)/.exec(head)?.[1] ?? '';
  const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0);
  const behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0);
  const changes: GitStatus['changes'] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? '';
    const code = entry.slice(0, 2);
    changes.push({ path: entry.slice(3), kind: kindOf(code) });
    // A rename or copy is followed by one more entry: the old name.
    if (code.includes('R') || code.includes('C')) {
      index += 1;
    }
  }
  const listed = await git(project.path, ['branch', '--format=%(refname:short)']);
  const branches = listed.output.split('\n').filter((name) => name !== '');
  return {
    projectId: project.id,
    repo: true,
    branch,
    branches,
    worktrees: await gitWorktrees(project),
    upstream,
    ahead,
    behind,
    // The worktrees folder is endjoy's own; it is not one of the user's changes.
    changes: changes.filter((change) => !change.path.startsWith(`${WORKTREES}/`)),
    commits: await gitLog(project),
  };
}

const LOG_COUNT = 30;
// Separates the fields of one commit in `git log` output; it cannot appear in them.
const FIELD = '\u001F';

// The latest commits of the current branch. None in a repository without commits.
async function gitLog(project: Project): Promise<GitStatus['commits']> {
  const log = await git(project.path, [
    'log',
    `-${LOG_COUNT}`,
    `--format=%h${FIELD}%s${FIELD}%an${FIELD}%aI`,
  ]);
  return log.output
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [hash = '', subject = '', author = '', at = ''] = line.split(FIELD);
      return { hash, subject, author, at };
    });
}

// Everything one commit changed: its message, the files it touched, and the diff.
export async function gitShow(project: Project, hash: string): Promise<GitDiff> {
  const subject = await git(project.path, ['log', '-1', '--format=%s', hash]);
  if (!subject.ok) {
    throw new Error('That commit is not in this repository.');
  }
  const { output } = await git(project.path, ['show', '--stat', '--patch', '--format=%H%n%an, %aI%n%n%B', hash]);
  return {
    projectId: project.id,
    path: hash,
    diff: output.slice(0, MAX_DIFF_CHARS),
    commit: { hash, subject: subject.output.trim() },
  };
}

// Switches the project folder to another branch, creating it first if asked. Git
// decides whether that is safe: when uncommitted changes would be overwritten it
// refuses, and its own explanation is passed on.
export async function gitSwitch(project: Project, branch: string, create: boolean): Promise<void> {
  const name = branch.trim();
  // A name starting with a dash would be read by git as an option.
  if (name === '' || name.startsWith('-')) {
    throw new Error('That is not a valid branch name.');
  }
  await act(project, ['switch', ...(create ? ['--create'] : []), name], 'Git could not switch branches.');
}

// Pull and push talk to a server, which can hang. They get this long.
const NETWORK_TIMEOUT_MS = 60_000;

// Runs a git command that changes something. When git refuses, its own
// explanation is passed on as the error.
async function act(project: Project, args: Array<string>, fallback: string): Promise<void> {
  const child = Bun.spawn(['git', ...args], {
    cwd: project.path,
    stdout: 'ignore',
    stderr: 'pipe',
    // Without a terminal git cannot ask for a password; it fails with a message instead of waiting.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: NETWORK_TIMEOUT_MS,
  });
  const problem = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) {
    // Git prints progress before the reason. The lines that state the reason come first here.
    const lines = problem.trim().split('\n');
    const reasons = lines.filter((line) => /^(fatal|error|hint):|^ ! \[/.test(line));
    throw new Error((reasons.length > 0 ? reasons : lines).join('\n') || fallback);
  }
}

// Brings in the remote's new commits, only when that is a plain fast-forward.
// If both sides have new commits git refuses, and nothing changes.
export async function gitPull(project: Project): Promise<void> {
  await act(project, ['pull', '--ff-only'], 'Git could not pull.');
}

// Sends this branch's commits to its remote, never with force. A branch that
// follows no remote branch yet is published to `origin` under the same name.
export async function gitPush(project: Project): Promise<void> {
  const { upstream } = await gitStatus(project);
  await act(
    project,
    upstream === '' ? ['push', '--set-upstream', 'origin', 'HEAD'] : ['push'],
    'Git could not push.',
  );
}

// Where a project's worktrees live, inside the project folder.
const WORKTREES = '.worktrees';

// A worktree is named after its branch. Its folder uses the same name with any
// slash replaced, so `fix/login` lives in `.worktrees/fix-login`.
function worktreeFolder(name: string): string {
  const clean = name.trim();
  if (!/^[\w.][\w./-]*$/.test(clean) || clean.includes('..')) {
    throw new Error('Use letters, digits, dots, dashes, underscores and slashes for a worktree name.');
  }
  return join(WORKTREES, clean.replaceAll('/', '-'));
}

// Merges the commits of a worktree's branch into the branch of the project
// folder. Uncommitted work in the worktree is not part of it. It runs only on a
// clean project folder, and a merge that stops on conflicts is undone, so either
// the merge lands whole or nothing changes.
export async function gitWorktreeMerge(project: Project, name: string): Promise<void> {
  if (!(await gitWorktrees(project)).includes(name)) {
    throw new Error('That worktree no longer exists.');
  }
  const { branch } = await gitStatus(project);
  const dirty = await git(project.path, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty.output.trim() !== '') {
    throw new Error(
      `The project folder has uncommitted changes on ${branch}. Commit or put them aside first, so a merge cannot mix with them.`,
    );
  }
  const missing = await git(project.path, ['rev-list', '--count', `HEAD..${name}`]);
  if (missing.output.trim() === '0') {
    throw new Error(`Nothing to merge: ${name} has no commits that ${branch} lacks. Uncommitted work in a worktree is not merged.`);
  }
  const child = Bun.spawn(['git', 'merge', '--no-edit', name], {
    cwd: project.path,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  // Git reports conflicts on stdout and other refusals on stderr.
  const [out, problem] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if ((await child.exited) !== 0) {
    await git(project.path, ['merge', '--abort']);
    const reasons = `${out}\n${problem}`
      .split('\n')
      .filter((line) => /^(CONFLICT|fatal|error)/.test(line));
    throw new Error(
      [`Git could not merge ${name} into ${branch}, so nothing changed.`, ...reasons].join('\n'),
    );
  }
}

export function worktreePath(project: Project, name: string): string {
  return join(project.path, worktreeFolder(name));
}

async function gitWorktrees(project: Project): Promise<Array<string>> {
  const listed = await git(project.path, ['worktree', 'list', '--porcelain']);
  const names: Array<string> = [];
  let inside = false;
  for (const line of listed.output.split('\n')) {
    if (line.startsWith('worktree ')) {
      inside = line.includes(`${sep}${WORKTREES}${sep}`);
    } else if (inside && line.startsWith('branch refs/heads/')) {
      names.push(line.slice('branch refs/heads/'.length));
    }
  }
  return names;
}

// Makes sure a worktree exists for a branch, creating the branch from the
// current commit when it is new. Returns the folder agents should work in.
export async function gitWorktreeEnsure(project: Project, name: string): Promise<string> {
  const folder = worktreeFolder(name);
  const status = await gitStatus(project);
  if (!status.repo) {
    throw new Error('Worktrees need a git repository, and this folder is not one.');
  }
  if (!status.worktrees.includes(name.trim())) {
    // Keep the worktrees folder out of `git status` without touching the project's .gitignore.
    const exclude = join(project.path, '.git', 'info', 'exclude');
    const current = await readFile(exclude, 'utf8').catch(() => '');
    if (!current.split('\n').includes(`${WORKTREES}/`)) {
      await mkdir(dirname(exclude), { recursive: true });
      await writeFile(exclude, `${current}${current === '' || current.endsWith('\n') ? '' : '\n'}${WORKTREES}/\n`);
    }
    const existing = status.branches.includes(name.trim());
    await act(
      project,
      ['worktree', 'add', ...(existing ? [folder, name.trim()] : ['-b', name.trim(), folder])],
      'Git could not create the worktree.',
    );
  }
  return join(project.path, folder);
}

// Removes a worktree's folder. Git refuses while it holds uncommitted changes.
// The branch and its commits stay.
export async function gitWorktreeRemove(project: Project, name: string): Promise<void> {
  await act(project, ['worktree', 'remove', worktreeFolder(name)], 'Git could not remove the worktree.');
}

// The uncommitted changes of one file, as a unified diff. A file git does not
// track yet is shown as added in full.
export async function gitDiff(project: Project, path: string): Promise<GitDiff> {
  let { output } = await git(project.path, ['diff', 'HEAD', '--', path]);
  if (output === '') {
    ({ output } = await git(project.path, ['diff', '--no-index', '--', '/dev/null', path]));
  }
  return { projectId: project.id, path, diff: output.slice(0, MAX_DIFF_CHARS) };
}
