import type { Access, AgentSettings, ClientMessage } from '../shared/protocol.ts';

// What a paired device may ask for, by its level. A client on this computer may
// ask for anything; its own checks (remote access, sign-in) stay where they are.

// Everything a View only device may send: reading, never changing.
const READING = new Set<ClientMessage['type']>([
  'conversations.list',
  'conversation.open',
  'notes.list',
  'agent.options',
  'agent.usage',
  'accounts.status',
  'agent.skills',
  'mention.search',
  'workflows.list',
  'processes.list',
  'process.output',
  'tools.list',
  'git.status',
  'git.diff',
  'git.show',
  'files.list',
  'files.read',
  'files.find',
  'doc.comments',
  'doc.versions',
  'doc.version',
  'docs.meta',
  'docs.archived.search',
]);

// What stays on the computer for a Limited device: answering agents' permission
// requests, and the project's tools.
const FULL_ONLY = new Set<ClientMessage['type']>(['approval.answer', 'tool.start', 'tool.stop', 'tool.seen', 'tool.output']);

export const VIEW_ONLY_MESSAGE = 'This device has View only access. Change it on the computer endjoy runs on.';
export const LIMITED_MESSAGE =
  'This device has Limited access: agent approvals and tools stay on the computer endjoy runs on.';

// Why a device at this level may not send this message, or undefined if it may.
export function refusal(access: Access, message: ClientMessage): string | undefined {
  if (access === 'view' && !READING.has(message.type)) {
    // Opening a conversation marks it read; that changes nothing worth refusing.
    const markingRead =
      message.type === 'conversation.update' &&
      message.unread === false &&
      message.completed === undefined &&
      message.pinned === undefined &&
      message.title === undefined &&
      message.label === undefined &&
      message.snoozedUntil === undefined;
    return markingRead ? undefined : VIEW_ONLY_MESSAGE;
  }
  if (access === 'limited' && FULL_ONLY.has(message.type)) {
    return LIMITED_MESSAGE;
  }
  return undefined;
}

// A Limited device does not choose permission modes: its settings keep the mode
// already chosen on the computer, or none (the agent's own default).
export function keepMode(settings: AgentSettings | undefined, mode: string | undefined): AgentSettings | undefined {
  if (settings === undefined) {
    return undefined;
  }
  const { mode: _asked, ...rest } = settings;
  return mode === undefined ? rest : { ...rest, mode };
}
