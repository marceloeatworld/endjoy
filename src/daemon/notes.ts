// A project's notes: sticky notes on a reply's words, on a whole conversation,
// or free notes not tied to any message. One JSON file per project.

import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { NoteSchema } from '../shared/protocol.ts';
import type { Note } from '../shared/protocol.ts';
import { isMissing, writeFileWhole } from './store.ts';
import { newId } from './turn.ts';

const MAX_NOTES = 10_000;

// Changes to one project's notes run one after another, so two at once cannot
// both read the file and then each write it without the other's change.
const queues = new Map<string, Promise<unknown>>();
async function serially(dataDir: string, projectId: string, work: () => Promise<void>): Promise<void> {
  const key = fileOf(dataDir, projectId);
  const next = (queues.get(key) ?? Promise.resolve()).then(work, work);
  queues.set(key, next.catch(() => {}));
  return next;
}

function fileOf(dataDir: string, projectId: string): string {
  return join(dataDir, 'notes', `${projectId}.json`);
}

export async function readNotes(dataDir: string, projectId: string): Promise<Array<Note>> {
  try {
    return z.array(NoteSchema).parse(JSON.parse(await readFile(fileOf(dataDir, projectId), 'utf8')));
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
}

async function writeNotes(dataDir: string, projectId: string, notes: Array<Note>): Promise<void> {
  await mkdir(join(dataDir, 'notes'), { recursive: true });
  await writeFileWhole(fileOf(dataDir, projectId), `${JSON.stringify(notes, null, 2)}\n`);
}

// Adds a note, or with `id` changes the text of one.
export async function saveNote(
  dataDir: string,
  projectId: string,
  input: { id?: string | undefined; conversationId?: string | undefined; eventId?: string | undefined; quote?: string | undefined; text: string },
): Promise<void> {
  return serially(dataDir, projectId, async () => saveNow(dataDir, projectId, input));
}

async function saveNow(
  dataDir: string,
  projectId: string,
  input: { id?: string | undefined; conversationId?: string | undefined; eventId?: string | undefined; quote?: string | undefined; text: string },
): Promise<void> {
  const notes = await readNotes(dataDir, projectId);
  const at = new Date().toISOString();
  if (input.id !== undefined) {
    const found = notes.find((note) => note.id === input.id);
    if (found === undefined) {
      throw new Error('That note was deleted.');
    }
    found.text = input.text;
    found.updatedAt = at;
    await writeNotes(dataDir, projectId, notes);
    return;
  }
  if (notes.length >= MAX_NOTES) {
    throw new Error(`A project holds up to ${MAX_NOTES} notes. Delete some first.`);
  }
  const note: Note = { id: newId(), text: input.text, createdAt: at, updatedAt: at };
  if (input.conversationId !== undefined) {
    note.conversationId = input.conversationId;
  }
  if (input.eventId !== undefined) {
    note.eventId = input.eventId;
  }
  if (input.quote !== undefined) {
    note.quote = input.quote;
  }
  await writeNotes(dataDir, projectId, [...notes, note]);
}

export async function removeNote(dataDir: string, projectId: string, id: string): Promise<void> {
  return serially(dataDir, projectId, async () => {
    const notes = await readNotes(dataDir, projectId);
    await writeNotes(
      dataDir,
      projectId,
      notes.filter((note) => note.id !== id),
    );
  });
}

// Deletes the notes on a conversation; free notes stay.
export async function forgetConversationNotes(dataDir: string, projectId: string, conversationId: string): Promise<void> {
  return serially(dataDir, projectId, async () => {
    const notes = await readNotes(dataDir, projectId);
    const kept = notes.filter((note) => note.conversationId !== conversationId);
    if (kept.length !== notes.length) {
      await writeNotes(dataDir, projectId, kept);
    }
  });
}

export async function forgetNotes(dataDir: string, projectId: string): Promise<void> {
  await rm(fileOf(dataDir, projectId), { force: true });
}
