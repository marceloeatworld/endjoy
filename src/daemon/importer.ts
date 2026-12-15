// Finds past Claude Code and Codex conversations held in the agents' own
// folders for a project, and reads their messages for import. The original
// files are only read, never changed.

import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Account, PastConversation } from '../shared/protocol.ts';
import { claudeDir, codexDir } from './accounts.ts';

export type PastMessage = { role: 'user' | 'assistant'; text: string; at: string };

type Found = PastConversation & { file: string };

// Tool activity and images are left out; an image leaves this line instead.
const IMAGE_NOTE = '[An image was here; images are not imported]';
// Lines the agents add to the user's side that the user did not write.
const NOT_WRITTEN = /^\s*<(?:command-|local-command|system-reminder|environment_context|user_instructions|permissions)|^# AGENTS\.md instructions/u;
const LIMIT = 1000;

function inside(folder: string, project: string): boolean {
  return folder === project || folder.startsWith(`${project}/`);
}

// Claude Code keeps a project's sessions in a folder named after its path, with
// every character other than a letter or digit turned into a dash.
function claudeFolderName(path: string): string {
  return path.replaceAll(/[^a-zA-Z0-9]/gu, '-');
}

async function lines(file: string): Promise<Array<unknown>> {
  const text = await readFile(file, 'utf8');
  const parsed: Array<unknown> = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    try {
      const value: unknown = JSON.parse(line);
      parsed.push(value);
    } catch {
      // A line cut short by a crash is left out.
    }
  }
  return parsed;
}

const TextPart = z.object({ type: z.string(), text: z.string().optional() });
const ClaudeLine = z.object({
  type: z.string(),
  cwd: z.string().optional(),
  timestamp: z.string().optional(),
  isMeta: z.boolean().optional(),
  isSidechain: z.boolean().optional(),
  aiTitle: z.string().optional(),
  summary: z.string().optional(),
  message: z.object({ content: z.union([z.string(), z.array(TextPart)]) }).optional(),
});

// The messages of a Claude Code session, the folder it ran in and its title.
async function readClaude(file: string): Promise<{ cwd: string | undefined; title: string | undefined; messages: Array<PastMessage> }> {
  let cwd: string | undefined;
  let title: string | undefined;
  const messages: Array<PastMessage> = [];
  for (const raw of await lines(file)) {
    const parsed = ClaudeLine.safeParse(raw);
    if (!parsed.success) {
      continue;
    }
    const line = parsed.data;
    cwd ??= line.cwd;
    if (line.type === 'ai-title' && line.aiTitle !== undefined) {
      title = line.aiTitle;
    } else if (line.type === 'summary' && line.summary !== undefined) {
      title ??= line.summary;
    }
    if ((line.type !== 'user' && line.type !== 'assistant') || line.isMeta === true || line.isSidechain === true || line.message === undefined) {
      continue;
    }
    const { content } = line.message;
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const text = parts
      .map((part) => (part.type === 'text' ? (part.text ?? '') : part.type === 'image' ? IMAGE_NOTE : ''))
      .filter((part) => part.trim() !== '' && !NOT_WRITTEN.test(part))
      .join('\n\n');
    if (text !== '') {
      messages.push({ role: line.type, text, at: line.timestamp ?? '' });
    }
  }
  return { cwd, title, messages };
}

const CodexLine = z.object({
  type: z.string(),
  timestamp: z.string().optional(),
  payload: z
    .object({
      type: z.string().optional(),
      cwd: z.string().optional(),
      message: z.string().optional(),
      images: z.array(z.unknown()).nullish(),
    })
    .optional(),
});

async function readCodex(file: string): Promise<{ cwd: string | undefined; messages: Array<PastMessage> }> {
  let cwd: string | undefined;
  const messages: Array<PastMessage> = [];
  for (const raw of await lines(file)) {
    const parsed = CodexLine.safeParse(raw);
    if (!parsed.success || parsed.data.payload === undefined) {
      continue;
    }
    const { payload, type, timestamp } = parsed.data;
    if (type === 'session_meta') {
      cwd ??= payload.cwd;
    } else if (type === 'event_msg' && (payload.type === 'user_message' || payload.type === 'agent_message')) {
      const images = (payload.images ?? []).length > 0 ? `\n\n${IMAGE_NOTE}` : '';
      const text = `${payload.message ?? ''}${images}`.trim();
      if (text !== '' && !NOT_WRITTEN.test(text)) {
        messages.push({ role: payload.type === 'user_message' ? 'user' : 'assistant', text, at: timestamp ?? '' });
      }
    }
  }
  return { cwd, messages };
}

// The first line of a Codex session names the folder it ran in; reading only the
// start of each file keeps a scan of hundreds of sessions quick.
async function codexFolder(file: string): Promise<string | undefined> {
  const start = await Bun.file(file).slice(0, 65_536).text();
  const match = /"cwd":"((?:[^"\\]|\\.)*)"/u.exec(start);
  return match?.[1] === undefined ? undefined : z.string().parse(JSON.parse(`"${match[1]}"`));
}

async function files(folder: string, test: (name: string) => boolean): Promise<Array<string>> {
  const names = await readdir(folder, { recursive: true }).catch(() => []);
  return names.filter((name) => test(name)).map((name) => join(folder, name));
}

function firstWords(messages: Array<PastMessage>): string {
  const first = messages.find((message) => message.role === 'user')?.text ?? 'Imported conversation';
  const line = first.replaceAll(/\s+/gu, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}

// Past conversations that ran in the project folder or a folder inside it, newest
// first, leaving out the sessions in `known` (already in endjoy).
export async function findPast(projectPath: string, accounts: Array<Account>, known: Set<string>): Promise<Array<Found>> {
  const found: Array<Found> = [];
  const claudeDirs = new Set([claudeDir(undefined), ...accounts.flatMap((account) => (account.agent === 'claude' ? [claudeDir(account)] : []))]);
  const prefix = claudeFolderName(projectPath);
  for (const dir of claudeDirs) {
    const folders = await readdir(join(dir, 'projects')).catch(() => []);
    for (const folder of folders.filter((name) => name === prefix || name.startsWith(`${prefix}-`))) {
      for (const file of await files(join(dir, 'projects', folder), (name) => !name.includes('/') && name.endsWith('.jsonl'))) {
        const sessionId = file.slice(file.lastIndexOf('/') + 1, -'.jsonl'.length);
        if (known.has(sessionId)) {
          continue;
        }
        const { cwd, title, messages } = await readClaude(file);
        if (cwd === undefined || !inside(cwd, projectPath) || !messages.some((message) => message.role === 'user')) {
          continue;
        }
        const updatedAt = (await stat(file)).mtime.toISOString();
        found.push({ agent: 'claude', sessionId, title: title ?? firstWords(messages), updatedAt, messages: messages.length, file });
      }
    }
  }
  const codexDirs = new Set([codexDir(undefined), ...accounts.flatMap((account) => (account.agent === 'codex' ? [codexDir(account)] : []))]);
  for (const dir of codexDirs) {
    for (const file of await files(join(dir, 'sessions'), (name) => /rollout-.*\.jsonl$/u.test(name))) {
      const sessionId = /([0-9a-f-]{36})\.jsonl$/u.exec(file)?.[1] ?? file;
      if (known.has(sessionId)) {
        continue;
      }
      const folder = await codexFolder(file).catch(() => undefined);
      if (folder === undefined || !inside(folder, projectPath)) {
        continue;
      }
      const { messages } = await readCodex(file);
      if (!messages.some((message) => message.role === 'user')) {
        continue;
      }
      const updatedAt = (await stat(file)).mtime.toISOString();
      found.push({ agent: 'codex', sessionId, title: firstWords(messages), updatedAt, messages: messages.length, file });
    }
  }
  return found.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, LIMIT);
}

export async function readPast(found: Found): Promise<Array<PastMessage>> {
  return found.agent === 'claude' ? (await readClaude(found.file)).messages : (await readCodex(found.file)).messages;
}
