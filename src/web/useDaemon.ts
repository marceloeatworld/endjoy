import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';

import { DAEMON_PORT, parseMessage, ServerMessageSchema } from '../shared/protocol.ts';
import type {
  Account,
  AgentId,
  AgentInfo,
  Note,
  PastConversation,
  SecretInfo,
  AgentOptions,
  AgentUsage,
  Attachment,
  Choice,
  FileEntry,
  GitDiff,
  GitStatus,
  Mention,
  OpenFile,
  ProcessInfo,
  ToolInfo,
  ProcessOutput,
  RemoteAccess,
  Workflow,
  ClientMessage,
  Conversation,
  ConversationEvent,
  Project,
  ServerMessage,
  Thread,
  Settings,
} from '../shared/protocol.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', 'tauri.localhost']);
// True when this page was opened on another device, from the daemon's own address.
export const isRemoteClient = !LOCAL_HOSTS.has(location.hostname);
const TOKEN_KEY = 'endjoy.deviceToken';

// The full address of something the daemon serves over HTTP, such as a preview.
export function daemonHttp(path: string): string {
  return isRemoteClient ? `${location.protocol}//${location.host}${path}` : `http://127.0.0.1:${DAEMON_PORT}${path}`;
}

// A client on the daemon's computer connects directly. One on another device
// connects to the address it was loaded from and shows the token it got when pairing.
function daemonUrl(): string {
  if (!isRemoteClient) {
    return `ws://127.0.0.1:${DAEMON_PORT}`;
  }
  const token = localStorage.getItem(TOKEN_KEY) ?? '';
  return `ws://${location.host}?token=${encodeURIComponent(token)}`;
}

// Sends the code shown on the daemon's computer. On success the token is kept
// and the page reloads to connect with it. Returns the error to show otherwise.
export async function pairThisDevice(code: string, name: string): Promise<string> {
  const response = await fetch('/pair', { method: 'POST', body: JSON.stringify({ code, name }) });
  const answer = PairAnswer.parse(await response.json());
  if (answer.token === undefined) {
    return answer.error ?? 'Pairing failed.';
  }
  localStorage.setItem(TOKEN_KEY, answer.token);
  location.reload();
  return '';
}
const RECONNECT_MS = 1000;
const PairAnswer = z.object({ token: z.string().optional(), error: z.string().optional() });

export interface OpenConversation {
  conversation: Conversation;
  events: Array<ConversationEvent>;
  // Text of the reply being written, shown until the finished text arrives.
  streaming: string;
}

export interface DaemonState {
  connected: boolean;
  error: string;
  projects: Array<Project>;
  agents: Array<AgentInfo>;
  // What each agent offers (models, efforts, modes), once asked.
  options: Partial<Record<AgentId, AgentOptions>>;
  // Saved accounts of every agent.
  accounts: Array<Account>;
  settings: Settings | undefined;
  // Each project's notes, once asked.
  notes: Record<string, Array<Note>>;
  // Each project's past Claude Code and Codex conversations not yet imported,
  // with how many the last import added.
  imports: Record<string, { found: Array<PastConversation>; imported?: number | undefined }>;
  // Each project's secret names, once asked.
  secrets: Record<string, Array<SecretInfo>>;
  // A secret's value the user asked to see, until hidden.
  revealed: { projectId: string; name: string; value: string } | undefined;
  // Account and usage limits, as last asked, keyed by `usageKey`.
  usage: Record<string, AgentUsage>;
  // Skills an agent offers in a project, keyed by `skillsKey`.
  skills: Record<string, Array<Choice>>;
  // The latest answer to a search made by the @ picker.
  mentionResults: { projectId: string; query: string; items: Array<Mention> } | undefined;
  // Conversation lists by project id.
  conversations: Record<string, Array<Conversation>>;
  open: OpenConversation | undefined;
  // Files uploaded for the message being written, not sent yet.
  attachments: Array<Attachment>;
  // Folder listings that were asked for, keyed by project id and folder path.
  folders: Record<string, Array<FileEntry>>;
  // Goes up each time an agent finishes working in a project. Lists that show what
  // an agent may have changed (files, docs, git changes) load again when it does.
  revisions: Record<string, number>;
  // The project file shown in the editor, as last read from or saved to disk.
  file: OpenFile | undefined;
  // The latest result of Find in project.
  found: Extract<ServerMessage, { type: 'files.found' }> | undefined;
  // The versions of the doc last asked about, and the one last opened.
  versions: Extract<ServerMessage, { type: 'doc.versions' }> | undefined;
  version: Extract<ServerMessage, { type: 'doc.version' }> | undefined;
  // Comment threads by docKey.
  comments: Record<string, Array<Thread>>;
  // Sign-ins started from the app, and which saved accounts are signed in, by account id.
  signIns: Record<string, Extract<ServerMessage, { type: 'account.signin' }>>;
  signedIn: Record<string, boolean>;
  // Archived docs and doc folders by project id.
  docsMeta: Record<string, { archived: Array<string>; folders: Array<string> }>;
  // The latest answer to a search of archived docs.
  archivedFound: Extract<ServerMessage, { type: 'docs.archived.found' }> | undefined;
  // Git state by project id, and the diff being looked at.
  // Workflows by project id.
  workflows: Record<string, Array<Workflow>>;
  // Processes agents registered, by project id.
  processes: Record<string, Array<ProcessInfo>>;
  tools: Record<string, Array<ToolInfo>>;
  // The latest output asked for, of one tool.
  toolOutput: Extract<ServerMessage, { type: 'tool.output' }> | undefined;
  // What this connection may do: 'computer' here, a paired device's level elsewhere.
  access: Extract<ServerMessage, { type: 'access' }>['access'];
  // The home folder of the computer endjoy runs on.
  home: string | undefined;
  // Folders that complete the path last typed in Add a project.
  folderSuggestions: { path: string; folders: Array<string>; exists: boolean; canCreate: boolean } | undefined;
  // Where this device opens each previewed address, when it is not the daemon's computer.
  previews: Record<string, { port: number; key: string }>;
  // The output of the process being looked at, as last read.
  output: ProcessOutput | undefined;
  // Remote access as the owner sees it: addresses, paired devices, an active code.
  remote: RemoteAccess | undefined;
  git: Record<string, GitStatus>;
  diff: GitDiff | undefined;
}

// An agent's default sign-in has no account id.
export function usageKey(agent: AgentId, accountId: string | undefined): string {
  return `${agent}:${accountId ?? ''}`;
}

export function skillsKey(projectId: string, agent: AgentId): string {
  return `${projectId}:${agent}`;
}

export function docKey(projectId: string, path: string): string {
  return `${projectId}\u0000${path}`;
}

export function folderKey(projectId: string, doc: boolean, path: string): string {
  return `${projectId}:${doc ? 'docs' : 'files'}:${path}`;
}

const INITIAL: DaemonState = {
  connected: false,
  error: '',
  projects: [],
  agents: [],
  accounts: [],
  settings: undefined,
  secrets: {},
  notes: {},
  imports: {},
  revealed: undefined,
  options: {},
  usage: {},
  skills: {},
  mentionResults: undefined,
  conversations: {},
  open: undefined,
  attachments: [],
  folders: {},
  revisions: {},
  file: undefined,
  found: undefined,
  versions: undefined,
  version: undefined,
  comments: {},
  docsMeta: {},
  archivedFound: undefined,
  signIns: {},
  signedIn: {},
  workflows: {},
  processes: {},
  tools: {},
  toolOutput: undefined,
  access: 'computer',
  home: undefined,
  folderSuggestions: undefined,
  previews: {},
  output: undefined,
  remote: undefined,
  git: {},
  diff: undefined,
};

function upsert(events: Array<ConversationEvent>, event: ConversationEvent): Array<ConversationEvent> {
  const index = events.findIndex((existing) => existing.id === event.id);
  return index === -1 ? [...events, event] : events.with(index, event);
}

function reduce(state: DaemonState, message: ServerMessage): DaemonState {
  switch (message.type) {
    case 'projects':
      return { ...state, projects: message.projects, error: '' };
    case 'agents':
      return { ...state, agents: message.agents };
    case 'accounts':
      return { ...state, accounts: message.accounts };
    case 'settings':
      return { ...state, settings: message.settings };
    case 'secrets':
      return {
        ...state,
        secrets: { ...state.secrets, [message.projectId]: message.secrets },
        // A value on screen whose secret is gone or replaced is hidden.
        revealed:
          state.revealed?.projectId === message.projectId ? undefined : state.revealed,
      };
    case 'imports':
      return { ...state, imports: { ...state.imports, [message.projectId]: { found: message.found, imported: message.imported } } };
    case 'notes':
      return { ...state, notes: { ...state.notes, [message.projectId]: message.notes } };
    case 'secret.value':
      return { ...state, revealed: { projectId: message.projectId, name: message.name, value: message.value } };
    case 'files.listed':
      return {
        ...state,
        folders: { ...state.folders, [folderKey(message.projectId, message.doc, message.path)]: message.entries },
      };
    case 'files.opened':
      return { ...state, file: message.file, diff: undefined, error: '' };
    case 'files.found':
      return { ...state, found: message };
    case 'account.signin':
      return { ...state, signIns: { ...state.signIns, [message.accountId]: message } };
    case 'accounts.status':
      return { ...state, signedIn: message.signedIn };
    case 'docs.archived.found':
      return { ...state, archivedFound: message };
    case 'docs.meta':
      return {
        ...state,
        docsMeta: { ...state.docsMeta, [message.projectId]: { archived: message.archived, folders: message.folders } },
      };
    case 'files.moved': {
      const file = state.file;
      const inside =
        file?.projectId === message.projectId &&
        file.doc === message.doc &&
        (file.path === message.from || file.path.startsWith(`${message.from}/`));
      if (!file || !inside) {
        return state;
      }
      // A rename keeps the file's content and modification time, so it stays open under its new path.
      return {
        ...state,
        file: message.to === undefined ? undefined : { ...file, path: message.to + file.path.slice(message.from.length) },
      };
    }
    case 'doc.versions':
      return { ...state, versions: message };
    case 'doc.version':
      return { ...state, version: message };
    case 'doc.comments':
      return { ...state, comments: { ...state.comments, [docKey(message.projectId, message.path)]: message.threads } };
    case 'workflows':
      return {
        ...state,
        workflows: { ...state.workflows, [message.projectId]: message.workflows },
      };
    case 'preview.opened':
      return { ...state, previews: { ...state.previews, [message.address]: { port: message.port, key: message.key } } };
    case 'tool.output':
      return { ...state, toolOutput: message };
    case 'access':
      return { ...state, access: message.access, home: message.home };
    case 'folders.suggested':
      return {
        ...state,
        folderSuggestions: { path: message.path, folders: message.folders, exists: message.exists, canCreate: message.canCreate },
      };
    case 'tools':
      return { ...state, tools: { ...state.tools, [message.projectId]: message.tools } };
    case 'processes':
      return {
        ...state,
        processes: { ...state.processes, [message.projectId]: message.processes },
      };
    case 'process.output':
      return { ...state, output: message.output };
    case 'remote':
      return { ...state, remote: message.remote };
    case 'git.status':
      return { ...state, git: { ...state.git, [message.status.projectId]: message.status } };
    case 'git.diff':
      return { ...state, diff: message.diff, file: undefined };
    case 'attachment.saved':
      return { ...state, attachments: [...state.attachments, message.attachment] };
    case 'agent.skills':
      return {
        ...state,
        skills: { ...state.skills, [skillsKey(message.projectId, message.agent)]: message.skills },
      };
    case 'mention.results':
      return {
        ...state,
        mentionResults: { projectId: message.projectId, query: message.query, items: message.items },
      };
    case 'agent.usage':
      return {
        ...state,
        usage: { ...state.usage, [usageKey(message.usage.agent, message.usage.accountId)]: message.usage },
      };
    case 'agent.options':
      return { ...state, options: { ...state.options, [message.options.agent]: message.options } };
    case 'error':
      return { ...state, error: message.message };
    case 'conversations': {
      const open = state.open;
      const current = message.conversations.find((item) => item.id === open?.conversation.id);
      const before = state.conversations[message.projectId] ?? [];
      const finished = message.conversations.some((item) => {
        const was = before.find((old) => old.id === item.id)?.status;
        return (was === 'working' || was === 'watching') && item.status !== was;
      });
      // An agent just finished here: forget the folder listings of this project,
      // so the trees ask again, and tell the other lists to reload.
      const prefix = `${message.projectId}:`;
      const folders = finished
        ? Object.fromEntries(Object.entries(state.folders).filter(([key]) => !key.startsWith(prefix)))
        : state.folders;
      const revisions = finished
        ? { ...state.revisions, [message.projectId]: (state.revisions[message.projectId] ?? 0) + 1 }
        : state.revisions;
      return {
        ...state,
        folders,
        revisions,
        conversations: { ...state.conversations, [message.projectId]: message.conversations },
        // A conversation deleted elsewhere closes here too.
        open:
          open && current
            ? { ...open, conversation: current }
            : open?.conversation.projectId === message.projectId
              ? undefined
              : open,
      };
    }
    case 'conversation.opened':
      return {
        ...state,
        error: '',
        open: { conversation: message.conversation, events: message.events, streaming: '' },
      };
    case 'conversation.event': {
      const open = state.open;
      if (open?.conversation.id !== message.conversationId) {
        return state;
      }
      return {
        ...state,
        open: {
          ...open,
          events: upsert(open.events, message.event),
          // The finished text replaces what was streamed so far.
          streaming: message.event.kind === 'assistant' ? '' : open.streaming,
        },
      };
    }
    case 'conversation.delta': {
      const open = state.open;
      if (open?.conversation.id !== message.conversationId) {
        return state;
      }
      return { ...state, open: { ...open, streaming: open.streaming + message.text } };
    }
  }
}

// Keeps one WebSocket to the daemon, reconnects when it drops, and folds the
// daemon's messages into the state the screens render.
export function useDaemon() {
  const [state, setState] = useState(INITIAL);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function connect() {
      // A device that never paired has nothing to connect with; it shows the pairing screen.
      if (isRemoteClient && localStorage.getItem(TOKEN_KEY) === null) {
        return;
      }
      const socket = new WebSocket(daemonUrl());
      socketRef.current = socket;
      socket.addEventListener('open', () => {
        setState((previous) => ({ ...previous, connected: true }));
      });
      socket.addEventListener('message', (event: MessageEvent<string>) => {
        const message = parseMessage(ServerMessageSchema, event.data);
        if (message) {
          setState((previous) => reduce(previous, message));
        }
      });
      socket.addEventListener('close', () => {
        setState((previous) => ({ ...previous, connected: false }));
        if (!closed) {
          timer = setTimeout(connect, RECONNECT_MS);
        }
      });
    }

    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      socketRef.current?.close();
    };
  }, []);

  const send = useCallback((message: ClientMessage) => {
    socketRef.current?.send(JSON.stringify(message));
  }, []);

  const closeConversation = useCallback(() => {
    setState((previous) => ({ ...previous, open: undefined }));
  }, []);

  // Drops uploaded files from the message being written: one, or all after sending.
  const dropAttachments = useCallback((path?: string) => {
    setState((previous) => ({
      ...previous,
      attachments: previous.attachments.filter((item) => path !== undefined && item.path !== path),
    }));
  }, []);

  const closeFile = useCallback(() => {
    setState((previous) => ({ ...previous, file: undefined, diff: undefined }));
  }, []);

  return { state, send, closeConversation, dropAttachments, closeFile };
}
