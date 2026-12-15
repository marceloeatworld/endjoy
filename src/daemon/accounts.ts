import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { z } from 'zod';

import { AccountSchema } from '../shared/protocol.ts';
import type { Account, AccountAgent } from '../shared/protocol.ts';
import { isMissing, writeFileWhole } from './store.ts';

// The variable that points each agent at a config folder other than its default one.
const CONFIG_VARIABLE: Record<AccountAgent, string> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
};

// The environment an agent runs with on an account. Without one, the agent
// inherits the daemon's environment and uses its default sign-in.
// Environment variables for an agent's process.
export interface AgentEnv {
  [name: string]: string | undefined;
}

export function accountEnv(account: Account | undefined): AgentEnv {
  if (account === undefined) {
    return process.env;
  }
  const env: AgentEnv = { ...process.env, [CONFIG_VARIABLE[account.agent]]: account.dir };
  if (account.api !== undefined) {
    // A key of the daemon's own environment would win over the account's.
    delete env['ANTHROPIC_API_KEY'];
    env['ANTHROPIC_BASE_URL'] = account.api.baseUrl;
    env['ANTHROPIC_AUTH_TOKEN'] = readFileSync(join(account.dir, API_KEY_FILE), 'utf8').trim();
    // Claude Code asks for its own model names; the provider's model stands in for all of them.
    if (account.api.model !== undefined) {
      for (const variable of MODEL_VARIABLES) {
        env[variable] = account.api.model;
      }
    }
  }
  return env;
}

// The file in an API key account's folder that holds its key, readable by this user only.
const API_KEY_FILE = 'endjoy-api-key';
const MODEL_VARIABLES = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];

// Keys travel to the provider: over HTTPS, or plain HTTP only to this computer.
function checkBaseUrl(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  const local = url !== undefined && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url === undefined || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new Error('Enter the provider address starting with https://, such as https://api.deepseek.com/anthropic');
  }
  return url.toString().replace(/\/$/, '');
}

// The config folder Claude Code uses on an account, or with the default sign-in.
export function claudeDir(account: Account | undefined): string {
  return account?.dir ?? process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude');
}

// Copies a Claude Code session to the folder of another account, so the
// conversation goes on in the same session there. A session is
// projects/<folder key>/<id>.jsonl, with a folder of the same name for its
// subagents and long tool results. Resolves false when the session is not
// found, and leaves a session already in the target as it is.
export async function carryClaudeSession(
  sessionId: string,
  from: Account | undefined,
  to: Account | undefined,
): Promise<boolean> {
  const source = join(claudeDir(from), 'projects');
  const target = join(claudeDir(to), 'projects');
  if (source === target) {
    return true;
  }
  const folders = await readdir(source).catch(() => []);
  for (const folder of folders) {
    const file = join(source, folder, `${sessionId}.jsonl`);
    if (!(await stat(file).then((info) => info.isFile(), () => false))) {
      continue;
    }
    await mkdir(join(target, folder), { recursive: true });
    await cp(file, join(target, folder, `${sessionId}.jsonl`), { force: false });
    const extras = join(source, folder, sessionId);
    if (await stat(extras).then((info) => info.isDirectory(), () => false)) {
      await cp(extras, join(target, folder, sessionId), { recursive: true, force: false });
    }
    return true;
  }
  return false;
}

// The config folder Codex uses on an account, or with the default sign-in.
export function codexDir(account: Account | undefined): string {
  return account?.dir ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex');
}

// The first line of a Codex session file names the sessions it was forked from.
const CodexSessionStart = z.object({
  type: z.literal('session_meta'),
  payload: z.object({
    forked_from_id: z.string().nullish(),
    history_base: z.object({ thread_id: z.string() }).nullish(),
  }),
});

// Copies a Codex session to the folder of another account, so the conversation
// goes on in the same session there. A session is
// sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl; Codex finds it by
// its id. A forked session reads the history of the one it came from, so those
// are copied too. Resolves false when the session is not found, and leaves
// files already in the target as they are.
export async function carryCodexSession(
  sessionId: string,
  from: Account | undefined,
  to: Account | undefined,
): Promise<boolean> {
  const source = join(codexDir(from), 'sessions');
  const target = join(codexDir(to), 'sessions');
  if (source === target) {
    return true;
  }
  const files = (await readdir(source, { recursive: true }).catch(() => [])).filter((path) =>
    path.endsWith('.jsonl'),
  );
  const copied = new Set<string>();
  const queue = [sessionId];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (copied.has(id)) {
      continue;
    }
    const path = files.find((file) => file.endsWith(`-${id}.jsonl`));
    if (path === undefined) {
      // The session itself is missing, or one it was forked from: either way
      // Codex could not read it in the other account.
      return false;
    }
    copied.add(id);
    await mkdir(join(target, path, '..'), { recursive: true });
    await cp(join(source, path), join(target, path), { force: false });
    const firstLine = (await readFile(join(source, path), 'utf8')).split('\n', 1)[0] ?? '';
    const start = CodexSessionStart.safeParse(JSON.parse(firstLine || 'null'));
    if (start.success) {
      const { forked_from_id: forkedFrom, history_base: base } = start.data.payload;
      queue.push(...[forkedFrom, base?.thread_id].filter((parent): parent is string => typeof parent === 'string'));
    }
  }
  return true;
}

// Saved accounts of every agent. Removing one forgets it; its folder stays on disk.
export class AccountStore {
  private readonly file: string;
  private readonly dir: string;
  private accounts: Array<Account> = [];

  constructor(dataDir: string) {
    this.file = join(dataDir, 'accounts.json');
    this.dir = join(dataDir, 'accounts');
  }

  async load(): Promise<void> {
    try {
      this.accounts = z.array(AccountSchema).parse(JSON.parse(await readFile(this.file, 'utf8')));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }

  list(): Array<Account> {
    return this.accounts;
  }

  has(accountId: string): boolean {
    return this.accounts.some((account) => account.id === accountId);
  }

  find(accountId: string | undefined): Account | undefined {
    return this.accounts.find((account) => account.id === accountId);
  }

  async add(
    agent: AccountAgent,
    label: string,
    path: string | undefined,
    api?: { baseUrl: string; key: string; model?: string | undefined },
  ): Promise<void> {
    const id = randomBytes(4).toString('hex');
    let dir: string;
    if (api !== undefined) {
      if (agent !== 'claude') {
        throw new Error('API key accounts are for Claude Code.');
      }
      const baseUrl = checkBaseUrl(api.baseUrl);
      dir = join(this.dir, id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFileWhole(join(dir, API_KEY_FILE), `${api.key.trim()}\n`, 0o600);
      const model = api.model?.trim() === '' ? undefined : api.model?.trim();
      this.accounts = [...this.accounts, { id, agent, label: label.trim(), dir, api: { baseUrl, model } }];
      await this.save();
      return;
    }
    if (path === undefined || path.trim() === '') {
      dir = join(this.dir, id);
      await mkdir(dir, { recursive: true });
    } else {
      dir = path.trim();
      if (!isAbsolute(dir)) {
        throw new Error('Enter the full path of the folder, starting from the root.');
      }
      const info = await stat(dir).catch(() => undefined);
      if (!info?.isDirectory()) {
        throw new Error(`No folder at ${dir}`);
      }
      if (this.accounts.some((account) => account.agent === agent && account.dir === dir)) {
        throw new Error('That folder is already a saved account.');
      }
    }
    this.accounts = [...this.accounts, { id, agent, label: label.trim(), dir }];
    await this.save();
  }

  async remove(accountId: string): Promise<void> {
    this.accounts = this.accounts.filter((account) => account.id !== accountId);
    await this.save();
  }

  private async save(): Promise<void> {
    await mkdir(join(this.file, '..'), { recursive: true });
    await writeFileWhole(this.file, `${JSON.stringify(this.accounts, null, 2)}\n`);
  }
}
