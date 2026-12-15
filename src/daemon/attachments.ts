import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';

import type { Attachment } from '../shared/protocol.ts';
import { newId } from './turn.ts';

const MAX_BYTES = 20 * 1024 * 1024;
const ID_CHARS = 8;

function folderFor(dataDir: string, projectId: string): string {
  return join(dataDir, 'projects', projectId, 'attachments');
}

// Stores a file the user added to a message, next to the project's conversations.
export async function saveAttachment(
  dataDir: string,
  projectId: string,
  name: string,
  base64: string,
): Promise<Attachment> {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_BYTES) {
    throw new Error(`${name} is too large. Files can be up to 20 MB.`);
  }
  const folder = folderFor(dataDir, projectId);
  await mkdir(folder, { recursive: true });
  const safeName = basename(name).replaceAll(/[^\w.-]+/g, '_') || 'file';
  const path = join(folder, `${newId().slice(0, ID_CHARS)}-${safeName}`);
  await writeFile(path, bytes);
  return { name, path };
}

// Only files this daemon stored for the project may be attached. A client cannot
// point an agent at some other path this way.
export function checkAttachments(
  dataDir: string,
  projectId: string,
  attachments: Array<Attachment>,
): void {
  const folder = folderFor(dataDir, projectId) + sep;
  for (const attachment of attachments) {
    // A note is text the daemon wrote itself; a client may not send one in.
    if (attachment.note !== undefined) {
      throw new Error(`${attachment.name} is not an attachment of this project.`);
    }
    if (!attachment.path.startsWith(folder) || attachment.path.includes(`${sep}..${sep}`)) {
      throw new Error(`${attachment.name} is not an attachment of this project.`);
    }
  }
}

// What the agent reads: the user's words, then where each attached file is.
export function withAttachments(text: string, attachments: Array<Attachment>): string {
  if (attachments.length === 0) {
    return text;
  }
  const files = attachments.filter((attachment) => attachment.note === undefined);
  const notes = attachments.flatMap((attachment) => (attachment.note === undefined ? [] : [attachment.note]));
  const parts = [text];
  if (files.length > 0) {
    const lines = files.map((attachment) => `- ${attachment.name}: ${attachment.path}`);
    parts.push(`Files the user points you to. Open them from these paths:\n${lines.join('\n')}`);
  }
  if (notes.length > 0) {
    parts.push(`What the user mentioned in this message:\n\n${notes.join('\n\n')}`);
  }
  return parts.join('\n\n');
}
