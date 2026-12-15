import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

import type { Account } from '../shared/protocol.ts';
import { accountEnv } from './accounts.ts';

// Signing in to a saved account from endjoy: the agent's own sign-in command
// runs with the account's folder, and what it prints (the page to open, a
// one-time code, whether it waits for a pasted code) goes to the client.

export type SignInState = {
  accountId: string;
  state: 'waiting' | 'done' | 'failed';
  // The page that signs in.
  url?: string;
  // A code to type on that page (Codex on another device).
  code?: string;
  // The command waits for the code the page shows after signing in (Claude Code).
  wantsCode?: boolean;
  message?: string;
};

// How long a sign-in may wait for the user.
const SIGN_IN_TIMEOUT_MS = 15 * 60_000;

const ESC = String.fromCodePoint(27);
const BELL = String.fromCodePoint(7);

// Removes colors and terminal hyperlinks, keeping the text.
function plain(text: string): string {
  let result = '';
  let at = 0;
  while (at < text.length) {
    const start = text.indexOf(ESC, at);
    if (start === -1) {
      result += text.slice(at);
      break;
    }
    result += text.slice(at, start);
    if (text[start + 1] === '[') {
      // A color or cursor sequence ends at its first letter.
      let end = start + 2;
      while (end < text.length && !/[A-Za-z]/.test(text[end] ?? '')) {
        end += 1;
      }
      at = end + 1;
    } else if (text[start + 1] === ']') {
      // A hyperlink marker ends with a bell or ESC backslash.
      const bell = text.indexOf(BELL, start);
      const terminator = text.indexOf(`${ESC}\\`, start + 1);
      const ends = [bell === -1 ? undefined : bell + 1, terminator === -1 ? undefined : terminator + 2].filter(
        (end): end is number => end !== undefined,
      );
      at = ends.length === 0 ? text.length : Math.min(...ends);
    } else {
      at = start + 1;
    }
  }
  return result;
}

function signInArgs(account: Account, local: boolean): [string, Array<string>] {
  if (account.agent === 'claude') {
    return ['claude', ['auth', 'login']];
  }
  // Codex's usual sign-in returns to a server on this computer, which a browser
  // on another device cannot reach; there a one-time code signs in instead.
  return ['codex', local ? ['login'] : ['login', '--device-auth']];
}

const running = new Map<string, ChildProcess>();

// Starts signing in to an account, replacing a sign-in of it still waiting.
// `local` says whether the browser is on this computer.
export function startSignIn(account: Account, local: boolean, report: (state: SignInState) => void): void {
  cancelSignIn(account.id);
  const [command, args] = signInArgs(account, local);
  const child = spawn(command, args, {
    env: accountEnv(account),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  running.set(account.id, child);
  let output = '';
  let shown: SignInState = { accountId: account.id, state: 'waiting' };
  const timer = setTimeout(() => {
    child.kill();
  }, SIGN_IN_TIMEOUT_MS);

  const read = (chunk: Buffer) => {
    output = plain(output + chunk.toString('utf8')).slice(-20_000);
    const next: SignInState = { accountId: account.id, state: 'waiting' };
    const url = /https:\/\/\S+/.exec(output)?.[0];
    if (url !== undefined) {
      next.url = url;
    }
    const code = /one-time code[^\n]*\n\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/.exec(output)?.[1];
    if (code !== undefined) {
      next.code = code;
    }
    // What the command said to the last code pasted, such as that it was cut short.
    const prompts = output.split(/paste code here if prompted >/i);
    if (prompts.length > 1) {
      next.wantsCode = true;
      const reply = prompts
        .slice(1)
        .map((part) => part.trim())
        .filter((part) => part !== '')
        .at(-1);
      if (reply !== undefined) {
        next.message = reply;
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(shown)) {
      shown = next;
      report(next);
    }
  };
  child.stdout?.on('data', read);
  child.stderr?.on('data', read);
  child.on('error', (error) => {
    clearTimeout(timer);
    running.delete(account.id);
    report({ accountId: account.id, state: 'failed', message: `Could not start ${command}: ${error.message}` });
  });
  child.on('exit', (exitCode) => {
    clearTimeout(timer);
    // Cancel took it off the list first, or a new sign-in of the account
    // took its place, which reports for itself.
    const current = running.get(account.id);
    if (current !== child) {
      if (current === undefined) {
        report({ accountId: account.id, state: 'failed', message: 'Sign-in canceled.' });
      }
      return;
    }
    running.delete(account.id);
    if (exitCode === 0) {
      report({ accountId: account.id, state: 'done' });
      return;
    }
    const last = output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('http'))
      .at(-1);
    report({
      accountId: account.id,
      state: 'failed',
      message: exitCode === null ? 'Sign-in stopped.' : (last ?? `Sign-in ended with code ${String(exitCode)}.`),
    });
  });
}

// Gives the waiting sign-in the code its page showed.
export function sendSignInCode(accountId: string, code: string): void {
  const child = running.get(accountId);
  if (child?.stdin === null || child?.stdin === undefined) {
    throw new Error('This sign-in is no longer waiting. Start it again.');
  }
  child.stdin.write(`${code.trim()}\n`);
}

export function cancelSignIn(accountId: string): void {
  running.get(accountId)?.kill();
  running.delete(accountId);
}

function claudeLoggedIn(output: string): boolean {
  try {
    const status: unknown = JSON.parse(output);
    return typeof status === 'object' && status !== null && 'loggedIn' in status && status.loggedIn === true;
  } catch {
    return false;
  }
}

// Whether an account is signed in, asked from the agent itself.
export async function isSignedIn(account: Account): Promise<boolean> {
  // An API key account needs no sign-in: its key is its credential.
  if (account.api !== undefined) {
    return true;
  }
  const args = account.agent === 'claude' ? ['auth', 'status'] : ['login', 'status'];
  return new Promise((resolve) => {
    const child = spawn(account.agent, args, { env: accountEnv(account), stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', () => {
      resolve(false);
    });
    child.on('exit', (exitCode) => {
      resolve(account.agent === 'codex' ? exitCode === 0 : claudeLoggedIn(output));
    });
  });
}
