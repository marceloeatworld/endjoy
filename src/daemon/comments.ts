import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { AgentIdSchema, ThreadSchema } from '../shared/protocol.ts';
import type { AgentId, Thread } from '../shared/protocol.ts';
import { locate } from './files.ts';
import type { Tree } from './files.ts';
import { isMissing, writeFileWhole } from './store.ts';
import { newId, now } from './turn.ts';

// Comment threads on docs, kept beside them in docs/.comments/<doc>.json.

const ThreadsSchema = ThreadSchema.array();

async function threadsFile(tree: Tree, doc: string): Promise<string> {
  // Checks that the doc path stays inside the docs.
  await locate(tree, doc);
  return join(tree.root, '.comments', `${doc}.json`);
}

export async function readThreads(tree: Tree, doc: string): Promise<Array<Thread>> {
  try {
    return ThreadsSchema.parse(JSON.parse(await readFile(await threadsFile(tree, doc), 'utf8')));
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
}

async function change(tree: Tree, doc: string, edit: (threads: Array<Thread>) => void): Promise<void> {
  const threads = await readThreads(tree, doc);
  edit(threads);
  const file = await threadsFile(tree, doc);
  await mkdir(dirname(file), { recursive: true });
  await writeFileWhole(file, `${JSON.stringify(threads, null, 2)}\n`);
}

export function findThread(threads: Array<Thread>, threadId: string): Thread {
  const thread = threads.find((each) => each.id === threadId);
  if (!thread) {
    throw new Error('That comment thread no longer exists.');
  }
  return thread;
}

// Starts a thread on some words of the doc and returns its id.
export async function startThread(tree: Tree, doc: string, quote: string, text: string, author: string): Promise<string> {
  const id = newId();
  await change(tree, doc, (threads) => {
    threads.push({
      id,
      quote,
      resolved: false,
      comments: [{ id: newId(), author, text, at: now() }],
      conversations: {},
    });
  });
  return id;
}

export async function reply(tree: Tree, doc: string, threadId: string, text: string, author: string): Promise<void> {
  await change(tree, doc, (threads) => {
    findThread(threads, threadId).comments.push({ id: newId(), author, text, at: now() });
  });
}

export async function setResolved(tree: Tree, doc: string, threadId: string, resolved: boolean): Promise<void> {
  await change(tree, doc, (threads) => {
    findThread(threads, threadId).resolved = resolved;
  });
}

// Notes which conversation of `agent` answers in a thread, and when it was asked.
export async function markAsked(
  tree: Tree,
  doc: string,
  threadId: string,
  agent: AgentId,
  conversationId: string,
): Promise<void> {
  await change(tree, doc, (threads) => {
    const thread = findThread(threads, threadId);
    thread.conversations[agent] = conversationId;
    thread.asked = { agent, conversationId, at: now() };
  });
}

// The agent that wrote in a thread last, if any did.
export function lastAgentIn(thread: Thread): AgentId | undefined {
  for (const comment of thread.comments.toReversed()) {
    const agent = AgentIdSchema.safeParse(comment.author);
    if (agent.success) {
      return agent.data;
    }
  }
  return undefined;
}

// The message that asks an agent to answer in a thread.
export function askMessage(doc: string, thread: Thread): string {
  const said = thread.comments.map((comment) => `${comment.author}: ${comment.text}`).join('\n');
  return [
    `Answer the comment on "${thread.quote.slice(0, 80)}" in the doc ${doc}.`,
    '',
    `Thread ${thread.id} on the words "${thread.quote}":`,
    said,
    '',
    `Read the doc with read_doc if you need it, then post your answer in this thread with comment_doc (name "${doc}", threadId "${thread.id}"). Change the doc only if the thread asks you to.`,
  ].join('\n');
}

// The open threads of a doc as an agent reads them after the doc's content.
export function describeOpenThreads(threads: Array<Thread>, content: string): string {
  const open = threads.filter((thread) => !thread.resolved);
  if (open.length === 0) {
    return '';
  }
  const described = open.map((thread) => {
    const gone = content.includes(thread.quote) ? '' : ' (these words are no longer in the doc)';
    const said = thread.comments.map((comment) => `  ${comment.author}: ${comment.text}`).join('\n');
    return `Thread ${thread.id} on "${thread.quote}"${gone}:\n${said}`;
  });
  return `\n\nOpen comments on this doc (reply or resolve with comment_doc):\n${described.join('\n\n')}`;
}
