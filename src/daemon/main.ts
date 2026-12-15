import type { ServerWebSocket } from 'bun';
import { homedir, networkInterfaces } from 'node:os';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';

import { ClientMessageSchema, DAEMON_PORT, MAX_PRESETS, parseMessage } from '../shared/protocol.ts';
import type { Access, Attachment, ClientMessage, Mention, Pin, Project, ServerMessage } from '../shared/protocol.ts';
import { keepMode, refusal } from './access.ts';
import { AccountStore } from './accounts.ts';
import { SettingsStore } from './settings.ts';
import { agentOptions, agentSkills, agentUsage, listAgents } from './agents.ts';
import { checkAttachments, saveAttachment } from './attachments.ts';
import { Conversations } from './conversations.ts';
import { Devices } from './devices.ts';
import {
  askMessage,
  findThread,
  lastAgentIn,
  markAsked,
  readThreads,
  reply,
  setResolved,
  startThread,
} from './comments.ts';
import {
  createEntry,
  deleteEntry,
  duplicateEntry,
  docFolders,
  findInTree,
  listFiles,
  moveEntry,
  pathInTree,
  readArchived,
  searchArchived,
  setArchived,
  listVersions,
  readTreeFile,
  readVersion,
  renameEntry,
  reveal,
  servePreview,
  treeFor,
  uploadEntry,
  withPreview,
  writeTreeFile,
} from './files.ts';
import { cancelSignIn, isSignedIn, sendSignInCode, startSignIn } from './signin.ts';
import type { Tree } from './files.ts';
import { gitDiff, gitPull, gitPush, gitShow, gitStatus, gitSwitch, gitWorktreeMerge, gitWorktreeRemove } from './git.ts';
import { runBridge } from './mcp-bridge.ts';
import { resolveMentions, searchMentions } from './mentions.ts';
import { PreviewProxies } from './previews.ts';
import { Processes } from './processes.ts';
import { ProjectTools } from './projectTools.ts';
import { findPast, readPast } from './importer.ts';
import { forgetConversationNotes, forgetNotes, readNotes, removeNote, saveNote } from './notes.ts';
import { addSecret, forgetSecrets, readSecrets, removeSecret, secretValue } from './secrets.ts';
import { dataDir, folderState, ProjectStore, suggestFolders } from './store.ts';
import { callTool, setToolBaseUrl } from './tools.ts';
import { COMPUTER, Workflows } from './workflows.ts';

// An agent started this program as its tool bridge, not as the daemon.
if (process.argv.includes('--mcp-bridge')) {
  await runBridge();
  process.exit(0);
}

// Browsers send an Origin header and any web page can try to open a socket to
// localhost, so only our own client origins are accepted. Programs that are not
// browsers send no Origin and are allowed.
const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'tauri://localhost',
  'http://tauri.localhost',
]);

// Every connected client subscribes to this topic and receives all broadcasts.
const CLIENTS_TOPIC = 'clients';

const TOOL_PATH = /^\/tools\/([a-z0-9-]+)$/;

function encode(message: ServerMessage): string {
  return JSON.stringify(message);
}

const store = new ProjectStore(dataDir());
await store.load();
const accounts = new AccountStore(dataDir());
await accounts.load();
const devices = new Devices(dataDir());
await devices.load();
const settings = new SettingsStore(dataDir());
await settings.load();

function broadcast(message: ServerMessage): void {
  server.publish(CLIENTS_TOPIC, encode(message));
}

// The folder a path in a tree is in, '' at the top.
function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

// Sends every client a folder of a tree again, after something in it changed.
async function sendFolder(tree: Tree, path: string): Promise<void> {
  broadcast({
    type: 'files.listed',
    projectId: tree.projectId,
    doc: tree.doc,
    path,
    entries: await listFiles(tree, path),
  });
  if (tree.doc) {
    broadcast(await docsMeta(tree));
  }
}

async function docsMeta(tree: Tree): Promise<ServerMessage> {
  return {
    type: 'docs.meta',
    projectId: tree.projectId,
    archived: await readArchived(tree),
    folders: await docFolders(tree),
  };
}

// Pins on something renamed follow it, and pins on something deleted go, with
// those inside a folder.
async function movePins(tree: Tree, from: string, to: string | undefined): Promise<void> {
  const inside = (pin: Pin) => pin.doc === tree.doc && (pin.path === from || pin.path.startsWith(`${from}/`));
  if (!(store.list().find((project) => project.id === tree.projectId)?.pins ?? []).some(inside)) {
    return;
  }
  await store.setPins(tree.projectId, (pins) => {
    const moved = pins.flatMap((pin) => {
      if (!inside(pin)) {
        return [pin];
      }
      return to === undefined ? [] : [{ ...pin, path: to + pin.path.slice(from.length) }];
    });
    // A pin left on a name that something else now takes counts once.
    return moved.filter(
      (pin, index) => moved.findIndex((other) => other.doc === pin.doc && other.path === pin.path) === index,
    );
  });
  broadcast(projectsMessage());
}

// Who the user's own comments are from.
const YOU = 'You';

// Sends every client the comment threads of a doc, after they change.
async function sendThreads(projectId: string, doc: string): Promise<void> {
  const tree = await treeFor(dataDir(), findProject(projectId), true);
  broadcast({ type: 'doc.comments', projectId, path: doc, threads: await readThreads(tree, doc) });
}

async function conversationsMessage(projectId: string): Promise<ServerMessage> {
  return { type: 'conversations', projectId, conversations: await conversations.list(projectId) };
}

const processes = new Processes((projectId) => {
  void processesMessage(projectId).then(broadcast);
});

const projectTools = new ProjectTools(dataDir(), (projectId) => {
  void toolsMessage(projectId).then(broadcast);
});

// A project's tools, with page-only tools' pages served like other HTML pages.
async function toolsMessage(projectId: string): Promise<ServerMessage> {
  const project = findProject(projectId);
  const tree = await treeFor(dataDir(), project, false);
  const tools = (await projectTools.list(project)).map((tool) =>
    tool.page === undefined
      ? tool
      : {
          ...tool,
          page: withPreview(tree, { projectId, doc: false, path: tool.page, content: '', mtime: 0 }).preview,
        },
  );
  return { type: 'tools', projectId, tools };
}

async function processesMessage(projectId: string): Promise<ServerMessage> {
  return { type: 'processes', projectId, processes: await processes.list(projectId) };
}

const conversations = new Conversations(dataDir(), accounts, {
  commentsChanged: (projectId, doc) => {
    void sendThreads(projectId, doc);
  },
  registerProcess: async (project, conversationId, pid, command) =>
    processes.register(project, conversationId, pid, command),
  startTool: async (project, slug, restart) =>
    ProjectTools.describe(
      await (restart ? projectTools.restart(project, slug) : projectTools.start(project, slug)),
    ),
  // `workflows` is created below; these run only once a turn calls a tool.
  listWorkflows: async (projectId) => workflows.list(projectId),
  // The user approves each save an agent asks for.
  saveWorkflow: async (input) => workflows.save(input, COMPUTER),
  runWorkflow: async (project, workflowId) => workflows.run(project, workflowId),
  conversationsChanged(projectId) {
    void conversationsMessage(projectId).then(broadcast);
  },
  event(conversationId, event) {
    broadcast({ type: 'conversation.event', conversationId, event });
  },
  delta(conversationId, text) {
    broadcast({ type: 'conversation.delta', conversationId, text });
  },
});
conversations.setAgentsAtOnce(settings.get().agentsAtOnce);

const workflows = new Workflows(dataDir(), {
  projects: () => store.list(),
  deviceKnown: (deviceId) => devices.list().some((device) => device.id === deviceId),
  defaultAgent: () => listAgents().find((agent) => agent.installed)?.id,
  start: async (project, agent, instructions, agentSettings) =>
    (await conversations.start(project, agent, instructions, agentSettings, [])).conversation.id,
  isWorking: (conversationId) => conversations.isWorking(conversationId),
  changed(projectId) {
    void workflowsMessage(projectId).then(broadcast);
  },
});

async function workflowsMessage(projectId: string): Promise<ServerMessage> {
  return { type: 'workflows', projectId, workflows: await workflows.list(projectId) };
}

const mentionSources = { dataDir: dataDir(), conversations, workflows };

function projectsMessage(): ServerMessage {
  return { type: 'projects', projects: store.list() };
}

// Whether each saved account is signed in, asked from the agents.
async function accountsStatus(): Promise<ServerMessage> {
  const list = accounts.list();
  const states = await Promise.all(list.map(async (account) => isSignedIn(account)));
  return { type: 'accounts.status', signedIn: Object.fromEntries(list.map((account, index) => [account.id, states[index] ?? false])) };
}

function accountsMessage(): ServerMessage {
  return { type: 'accounts', accounts: accounts.list() };
}

function findProject(projectId: string): Project {
  const project = store.list().find((candidate) => candidate.id === projectId);
  if (!project) {
    throw new Error('That project is no longer in the list.');
  }
  return project;
}

// What a message carries besides its text: uploaded files, after checking each
// one is a file of the project, and whatever it mentions with @.
async function attachmentsOf(message: {
  projectId: string;
  attachments?: Array<Attachment> | undefined;
  mentions?: Array<Mention> | undefined;
}): Promise<Array<Attachment>> {
  const attachments = message.attachments ?? [];
  checkAttachments(dataDir(), message.projectId, attachments);
  const mentioned = await resolveMentions(
    mentionSources,
    findProject(message.projectId),
    message.mentions ?? [],
  );
  return [...attachments, ...mentioned];
}

// What this connection may do: 'computer' on this computer, else its device's level.
function accessOf(data: SocketData): Access | 'computer' {
  if (data.local) {
    return 'computer';
  }
  return (data.deviceId === undefined ? undefined : devices.access(data.deviceId)) ?? 'view';
}

// The message as this connection may send it: refused when its level does not
// allow it, and without a permission mode when the device is Limited.
async function admit(data: SocketData, message: ClientMessage): Promise<ClientMessage> {
  const access = accessOf(data);
  if (access === 'computer') {
    return message;
  }
  const refused = refusal(access, message);
  if (refused !== undefined) {
    throw new Error(refused);
  }
  if (access !== 'limited') {
    return message;
  }
  switch (message.type) {
    case 'conversation.send':
    case 'conversation.retry': {
      const { conversation } = await conversations.open(message.projectId, message.conversationId);
      const agent = message.agent ?? conversation.agent;
      return { ...message, settings: keepMode(message.settings, conversation.settings[agent]?.mode) };
    }
    case 'conversation.start':
    case 'workflow.save':
    case 'workflow.run':
      return { ...message, settings: keepMode(message.settings, undefined) };
    case 'preset.save':
      return { ...message, settings: keepMode(message.settings, undefined) ?? {} };
    default:
      return message;
  }
}

// The names of a project's secrets, when added and last used. Never the values.
async function secretsMessage(projectId: string): Promise<ServerMessage> {
  const secrets = await readSecrets(dataDir(), projectId);
  return {
    type: 'secrets',
    projectId,
    secrets: secrets.map(({ name, addedAt, usedAt }) => (usedAt === undefined ? { name, addedAt } : { name, addedAt, usedAt })),
  };
}

async function handle(socket: ServerWebSocket<SocketData>, message: ClientMessage): Promise<void> {
  if (message.type.startsWith('remote.') && !socket.data.local) {
    throw new Error('Remote access is managed on the computer that runs endjoy.');
  }
  switch (message.type) {
    case 'remote.read':
      socket.send(encode(remoteMessage()));
      break;
    case 'remote.pair':
      devices.startPairing();
      socket.send(encode(remoteMessage()));
      break;
    case 'remote.access': {
      const before = devices.access(message.deviceId);
      await devices.setAccess(message.deviceId, message.access);
      if (before === 'full' && message.access !== 'full') {
        await withdrawFullAccess(message.deviceId);
      }
      // The device reconnects to get its new level.
      for (const remote of remoteSockets) {
        if (remote.data.deviceId === message.deviceId) {
          remote.close();
        }
      }
      socket.send(encode(remoteMessage()));
      break;
    }
    case 'remote.remove':
      await devices.remove(message.deviceId);
      // What that device saved now waits for review.
      for (const project of store.list()) {
        broadcast(await workflowsMessage(project.id));
      }
      for (const remote of remoteSockets) {
        if (remote.data.deviceId === message.deviceId) {
          remote.close();
        }
      }
      socket.send(encode(remoteMessage()));
      break;
    case 'projects.add':
      await store.add(message.path.trim(), message.create);
      broadcast(projectsMessage());
      break;
    case 'folders.suggest':
      socket.send(
        encode({
          type: 'folders.suggested',
          path: message.path,
          folders: await suggestFolders(message.path),
          ...(await folderState(message.path)),
        }),
      );
      break;
    case 'projects.remove':
      await store.remove(message.projectId);
      await forgetSecrets(dataDir(), message.projectId);
      await forgetNotes(dataDir(), message.projectId);
      broadcast(projectsMessage());
      break;
    case 'imports.find':
    case 'imports.run': {
      const project = findProject(message.projectId);
      const known = new Set<string>();
      for (const conversation of await conversations.list(project.id)) {
        if (conversation.importedFrom !== undefined) {
          known.add(conversation.importedFrom);
        }
        for (const session of Object.values(conversation.sessions)) {
          known.add(session.id);
        }
      }
      let found = await findPast(project.path, accounts.list(), known);
      let imported: number | undefined;
      if (message.type === 'imports.run') {
        const chosen = new Set(message.sessionIds);
        imported = 0;
        for (const past of found.filter((each) => chosen.has(each.sessionId))) {
          await conversations.importPast(project.id, past, await readPast(past), message.completed);
          imported += 1;
        }
        found = found.filter((each) => !chosen.has(each.sessionId));
      }
      socket.send(
        encode({
          type: 'imports',
          projectId: project.id,
          found: found.map(({ agent, sessionId, title, updatedAt, messages }) => ({ agent, sessionId, title, updatedAt, messages })),
          imported,
        }),
      );
      break;
    }
    case 'notes.list':
      findProject(message.projectId);
      socket.send(encode({ type: 'notes', projectId: message.projectId, notes: await readNotes(dataDir(), message.projectId) }));
      break;
    case 'note.save':
    case 'note.remove':
      findProject(message.projectId);
      await (message.type === 'note.save'
        ? saveNote(dataDir(), message.projectId, message)
        : removeNote(dataDir(), message.projectId, message.id));
      broadcast({ type: 'notes', projectId: message.projectId, notes: await readNotes(dataDir(), message.projectId) });
      break;
    case 'secrets.list':
      findProject(message.projectId);
      socket.send(encode(await secretsMessage(message.projectId)));
      break;
    case 'secret.add':
    case 'secret.remove':
    case 'secret.reveal':
      findProject(message.projectId);
      if (!socket.data.local) {
        throw new Error('Secrets are added, shown and removed only on the computer endjoy runs on.');
      }
      if (message.type === 'secret.reveal') {
        const value = await secretValue(dataDir(), message.projectId, message.name);
        socket.send(encode({ type: 'secret.value', projectId: message.projectId, name: message.name, value }));
        break;
      }
      await (message.type === 'secret.add'
        ? addSecret(dataDir(), message.projectId, message.name, message.value, message.replace ?? false)
        : removeSecret(dataDir(), message.projectId, message.name));
      broadcast(await secretsMessage(message.projectId));
      break;
    case 'conversations.list':
      socket.send(encode(await conversationsMessage(message.projectId)));
      break;
    case 'conversation.start': {
      if (message.text.trim() === '') {
        throw new Error('Write a message first.');
      }
      const started = await conversations.start(
        findProject(message.projectId),
        message.agent,
        message.text,
        message.settings,
        await attachmentsOf(message),
        undefined,
        message.worktree,
      );
      noteTurn(socket.data, started.conversation.id);
      socket.send(encode({ type: 'conversation.opened', ...started }));
      break;
    }
    case 'conversation.open': {
      const opened = await conversations.open(message.projectId, message.conversationId);
      socket.send(encode({ type: 'conversation.opened', ...opened }));
      break;
    }
    case 'conversation.send':
      if (message.text.trim() === '') {
        throw new Error('Write a message first.');
      }
      noteTurn(socket.data, message.conversationId);
      await conversations.send(
        findProject(message.projectId),
        message.conversationId,
        message.text,
        message.agent,
        message.settings,
        message.now ?? false,
        await attachmentsOf(message),
        message.after,
      );
      break;
    case 'conversation.stop':
      conversations.stop(message.conversationId);
      break;
    case 'conversation.delete': {
      const project = findProject(message.projectId);
      await conversations.remove(project.id, message.conversationId);
      await processes.stopOf(message.conversationId);
      await forgetConversationNotes(dataDir(), project.id, message.conversationId);
      broadcast({ type: 'notes', projectId: project.id, notes: await readNotes(dataDir(), project.id) });
      break;
    }
    case 'conversation.retry':
      noteTurn(socket.data, message.conversationId);
      await conversations.retry(findProject(message.projectId), message.conversationId, message.agent, message.settings);
      break;
    case 'workflows.list':
      socket.send(encode(await workflowsMessage(message.projectId)));
      break;
    case 'workflow.save':
      findProject(message.projectId);
      await workflows.save(message, savedBy(socket.data));
      break;
    case 'workflow.confirm':
      if (!socket.data.local) {
        throw new Error('Confirm it on the computer endjoy runs on.');
      }
      await workflows.confirm(message.projectId, message.workflowId);
      break;
    case 'workflow.remove':
      await workflows.remove(message.projectId, message.workflowId);
      break;
    case 'workflow.update':
      await workflows.update(message.projectId, message.workflowId, message);
      break;
    case 'workflow.duplicate':
      await workflows.duplicate(message.projectId, message.workflowId, savedBy(socket.data));
      break;
    case 'workflow.run': {
      const project = findProject(message.projectId);
      const conversationId = await workflows.run(
        project,
        message.workflowId,
        message.agent ? { agent: message.agent, settings: message.settings } : undefined,
      );
      noteTurn(socket.data, conversationId);
      const started = await conversations.open(project.id, conversationId);
      socket.send(encode({ type: 'conversation.opened', ...started }));
      break;
    }
    case 'preview.open': {
      const project = findProject(message.projectId);
      const listed =
        projectTools.serves(project.id, message.address) ||
        (await processes.list(project.id)).some((entry) => entry.addresses.includes(message.address));
      if (!listed) {
        throw new Error("That address is not one of this project's processes or tools.");
      }
      if (LOOPBACK.has(bindAddress)) {
        throw new Error('Only this computer can connect to endjoy, so the preview opens here directly.');
      }
      const opened = previews.open(Number(new URL(message.address).port));
      socket.send(encode({ type: 'preview.opened', address: message.address, ...opened }));
      break;
    }
    case 'tools.list':
      socket.send(encode(await toolsMessage(message.projectId)));
      break;
    case 'tool.start': {
      const project = findProject(message.projectId);
      await (message.restart === true
        ? projectTools.restart(project, message.slug)
        : projectTools.start(project, message.slug));
      break;
    }
    case 'tool.stop':
      projectTools.stop(message.projectId, message.slug);
      break;
    case 'tool.seen':
      projectTools.seen(message.projectId, message.slug);
      break;
    case 'tool.output':
      socket.send(
        encode({
          type: 'tool.output',
          projectId: message.projectId,
          slug: message.slug,
          text: projectTools.output(message.projectId, message.slug),
        }),
      );
      break;
    case 'processes.list':
      socket.send(encode(await processesMessage(message.projectId)));
      break;
    case 'process.output':
      socket.send(encode({ type: 'process.output', output: await processes.output(message.projectId, message.processId) }));
      break;
    case 'process.stop':
      await processes.stop(message.processId);
      break;
    case 'git.status':
      socket.send(encode({ type: 'git.status', status: await gitStatus(findProject(message.projectId)) }));
      break;
    case 'git.switch': {
      const project = findProject(message.projectId);
      await gitSwitch(project, message.branch, message.create);
      socket.send(encode({ type: 'git.status', status: await gitStatus(project) }));
      break;
    }
    case 'worktree.merge': {
      const project = findProject(message.projectId);
      await gitWorktreeMerge(project, message.name);
      socket.send(encode({ type: 'git.status', status: await gitStatus(project) }));
      break;
    }
    case 'worktree.remove': {
      const project = findProject(message.projectId);
      await gitWorktreeRemove(project, message.name);
      socket.send(encode({ type: 'git.status', status: await gitStatus(project) }));
      break;
    }
    case 'git.pull':
    case 'git.push': {
      const project = findProject(message.projectId);
      await (message.type === 'git.pull' ? gitPull(project) : gitPush(project));
      socket.send(encode({ type: 'git.status', status: await gitStatus(project) }));
      break;
    }
    case 'git.show':
      socket.send(
        encode({ type: 'git.diff', diff: await gitShow(findProject(message.projectId), message.hash) }),
      );
      break;
    case 'git.diff':
      socket.send(
        encode({ type: 'git.diff', diff: await gitDiff(findProject(message.projectId), message.path) }),
      );
      break;
    case 'files.list': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      socket.send(
        encode({
          type: 'files.listed',
          projectId: message.projectId,
          doc: message.doc,
          path: message.path,
          entries: await listFiles(tree, message.path),
        }),
      );
      break;
    }
    case 'doc.comments': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), true);
      socket.send(
        encode({
          type: 'doc.comments',
          projectId: message.projectId,
          path: message.path,
          threads: await readThreads(tree, message.path),
        }),
      );
      break;
    }
    case 'doc.comment': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), true);
      await startThread(tree, message.path, message.quote, message.text, YOU);
      await sendThreads(message.projectId, message.path);
      break;
    }
    case 'doc.reply': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), true);
      await reply(tree, message.path, message.threadId, message.text, YOU);
      await sendThreads(message.projectId, message.path);
      break;
    }
    case 'doc.resolve': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), true);
      await setResolved(tree, message.path, message.threadId, message.resolved);
      await sendThreads(message.projectId, message.path);
      break;
    }
    case 'doc.ask': {
      const project = findProject(message.projectId);
      const tree = await treeFor(dataDir(), project, true);
      const thread = findThread(await readThreads(tree, message.path), message.threadId);
      const agent = message.agent ?? lastAgentIn(thread) ?? listAgents().find((each) => each.installed)?.id;
      if (agent === undefined) {
        throw new Error('Install an agent first.');
      }
      const text = askMessage(message.path, thread);
      const earlier = thread.conversations[agent];
      // Asking the same agent again continues its conversation, unless it was deleted.
      const known =
        earlier !== undefined &&
        (await conversations.open(project.id, earlier).then(
          () => true,
          () => false,
        ));
      let conversationId: string;
      if (earlier !== undefined && known) {
        await conversations.send(project, earlier, text, undefined, undefined, false, []);
        conversationId = earlier;
      } else {
        conversationId = (await conversations.start(project, agent, text, undefined, [])).conversation.id;
      }
      await markAsked(tree, message.path, thread.id, agent, conversationId);
      await sendThreads(project.id, message.path);
      break;
    }
    case 'doc.versions': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), true);
      socket.send(
        encode({
          type: 'doc.versions',
          projectId: message.projectId,
          path: message.path,
          versions: await listVersions(tree, message.path),
        }),
      );
      break;
    }
    case 'doc.version': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), true);
      socket.send(
        encode({
          type: 'doc.version',
          projectId: message.projectId,
          path: message.path,
          id: message.id,
          content: await readVersion(tree, message.path, message.id),
        }),
      );
      break;
    }
    case 'docs.archived.search': {
      const project = findProject(message.projectId);
      const paths = await searchArchived(await treeFor(dataDir(), project, true), message.query);
      socket.send(encode({ type: 'docs.archived.found', projectId: project.id, query: message.query, paths }));
      break;
    }
    case 'files.find': {
      const project = findProject(message.projectId);
      const [docs, files] = await Promise.all([
        findInTree(await treeFor(dataDir(), project, true), message.query),
        findInTree(await treeFor(dataDir(), project, false), message.query),
      ]);
      socket.send(
        encode({
          type: 'files.found',
          projectId: project.id,
          query: message.query,
          lines: [...docs.lines, ...files.lines],
          more: docs.more || files.more,
        }),
      );
      break;
    }
    case 'files.read': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      socket.send(encode({ type: 'files.opened', file: withPreview(tree, await readTreeFile(tree, message.path)) }));
      break;
    }
    case 'files.create': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      const path = await createEntry(tree, message.folder, message.name, message.kind);
      await sendFolder(tree, message.folder);
      if (message.kind === 'file') {
        socket.send(encode({ type: 'files.opened', file: withPreview(tree, await readTreeFile(tree, path)) }));
      }
      break;
    }
    case 'files.rename': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      const to = await renameEntry(tree, message.path, message.name);
      broadcast({ type: 'files.moved', projectId: tree.projectId, doc: tree.doc, from: message.path, to });
      await movePins(tree, message.path, to);
      await sendFolder(tree, parentOf(message.path));
      break;
    }
    case 'files.upload': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), false);
      await uploadEntry(tree, message.folder, message.name, Buffer.from(message.data, 'base64'));
      await sendFolder(tree, message.folder);
      break;
    }
    case 'files.reveal': {
      if (!socket.data.local) {
        throw new Error('Files open in apps only on the computer endjoy runs on.');
      }
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      await reveal(tree, message.path, message.how);
      break;
    }
    case 'files.pin': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      // Checks the path stays inside its tree.
      await pathInTree(tree, message.path);
      await store.setPins(message.projectId, (pins) => {
        const others = pins.filter((pin) => pin.doc !== message.doc || pin.path !== message.path);
        if (!message.pinned) {
          return others;
        }
        // Pinning what is already pinned keeps its place.
        return others.length < pins.length ? pins : [...pins, { doc: message.doc, path: message.path, dir: message.dir }];
      });
      broadcast(projectsMessage());
      break;
    }
    case 'files.move': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      const to = await moveEntry(tree, message.path, message.folder);
      broadcast({ type: 'files.moved', projectId: tree.projectId, doc: tree.doc, from: message.path, to });
      await movePins(tree, message.path, to);
      await sendFolder(tree, parentOf(message.path));
      await sendFolder(tree, message.folder);
      break;
    }
    case 'docs.archive': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), true);
      await setArchived(tree, message.path, message.archived);
      if (message.archived) {
        // An archived doc's tab closes; it opens again from the archive.
        broadcast({ type: 'files.moved', projectId: tree.projectId, doc: true, from: message.path });
      }
      await sendFolder(tree, parentOf(message.path));
      break;
    }
    case 'docs.meta': {
      socket.send(encode(await docsMeta(await treeFor(dataDir(), findProject(message.projectId), true))));
      break;
    }
    case 'files.duplicate': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      const copy = await duplicateEntry(tree, message.path);
      await sendFolder(tree, parentOf(message.path));
      socket.send(encode({ type: 'files.opened', file: withPreview(tree, await readTreeFile(tree, copy)) }));
      break;
    }
    case 'files.delete': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      await deleteEntry(tree, message.path);
      broadcast({ type: 'files.moved', projectId: tree.projectId, doc: tree.doc, from: message.path });
      await movePins(tree, message.path, undefined);
      await sendFolder(tree, parentOf(message.path));
      break;
    }
    case 'files.write': {
      const tree = await treeFor(dataDir(), findProject(message.projectId), message.doc);
      socket.send(
        encode({
          type: 'files.opened',
          file: withPreview(tree, await writeTreeFile(tree, message.path, message.content, message.mtime)),
        }),
      );
      break;
    }
    case 'attachment.upload': {
      const attachment = await saveAttachment(dataDir(), message.projectId, message.name, message.data);
      socket.send(encode({ type: 'attachment.saved', attachment }));
      break;
    }
    case 'agent.options':
      socket.send(encode({ type: 'agent.options', options: await agentOptions(message.agent) }));
      break;
    case 'agent.skills':
      socket.send(
        encode({
          type: 'agent.skills',
          projectId: message.projectId,
          agent: message.agent,
          skills: await agentSkills(message.agent, findProject(message.projectId).path),
        }),
      );
      break;
    case 'mention.search':
      socket.send(
        encode({
          type: 'mention.results',
          projectId: message.projectId,
          query: message.query,
          items: await searchMentions(mentionSources, findProject(message.projectId), message.query),
        }),
      );
      break;
    case 'agent.usage': {
      const account = accounts.find(message.accountId);
      if (account !== undefined && account.agent !== message.agent) {
        throw new Error('That account belongs to another agent.');
      }
      socket.send(encode({ type: 'agent.usage', usage: await agentUsage(message.agent, account) }));
      break;
    }
    case 'account.add':
      if (message.label.trim() === '') {
        throw new Error('Give the account a name.');
      }
      if (message.api !== undefined && !socket.data.local) {
        throw new Error('Add an API key on the computer endjoy runs on.');
      }
      await accounts.add(message.agent, message.label, message.path, message.api);
      broadcast(accountsMessage());
      break;
    case 'account.signin': {
      const account = accounts.find(message.accountId);
      if (account === undefined) {
        throw new Error('That account is no longer saved.');
      }
      // The agent's usual sign-in returns to this computer, so another
      // device gets a way that works from its own browser.
      startSignIn(account, socket.data.local, (state) => {
        broadcast({ type: 'account.signin', ...state });
        if (state.state === 'done') {
          void accountsStatus().then(broadcast);
        }
      });
      break;
    }
    case 'account.signin.code':
      sendSignInCode(message.accountId, message.code);
      break;
    case 'account.signin.cancel':
      cancelSignIn(message.accountId);
      break;
    case 'accounts.status':
      socket.send(encode(await accountsStatus()));
      break;
    case 'account.remove':
      cancelSignIn(message.accountId);
      await accounts.remove(message.accountId);
      await store.forgetAccount(message.accountId);
      broadcast(accountsMessage());
      broadcast(projectsMessage());
      break;
    case 'project.account': {
      findProject(message.projectId);
      const account = message.accountId === null ? undefined : accounts.find(message.accountId);
      if (message.accountId !== null && account?.agent !== message.agent) {
        throw new Error('That account is not a saved account of this agent.');
      }
      await store.setAccount(message.projectId, message.agent, account?.id);
      broadcast(projectsMessage());
      break;
    }
    case 'project.onLimit':
      findProject(message.projectId);
      await store.setOnLimit(message.projectId, message.onLimit);
      broadcast(projectsMessage());
      break;
    case 'conversation.update':
      await conversations.update(message.projectId, message.conversationId, {
        completed: message.completed,
        pinned: message.pinned,
        unread: message.unread,
        title: message.title,
        label: message.label,
        snoozedUntil: message.snoozedUntil,
      });
      break;
    case 'conversation.worktree':
      await conversations.moveToWorktree(findProject(message.projectId), message.conversationId, message.name);
      break;
    case 'conversation.startNow':
      findProject(message.projectId);
      conversations.startNow(message.conversationId);
      break;
    case 'quiet.set':
      await settings.update({ quietUntil: message.until ?? undefined });
      broadcast({ type: 'settings', settings: settings.get() });
      break;
    case 'settings.update':
      await settings.update({ agentsAtOnce: message.agentsAtOnce });
      conversations.setAgentsAtOnce(message.agentsAtOnce);
      broadcast({ type: 'settings', settings: settings.get() });
      break;
    case 'preset.save': {
      const { presets } = settings.get();
      const same = presets.find((preset) => preset.name.toLowerCase() === message.name.toLowerCase());
      if (!same && presets.length >= MAX_PRESETS) {
        throw new Error(`Up to ${MAX_PRESETS} presets can be saved. Remove one first.`);
      }
      const preset = { id: same?.id ?? crypto.randomUUID(), name: message.name, agent: message.agent, settings: message.settings };
      await settings.update({
        presets: same ? presets.map((each) => (each.id === same.id ? preset : each)) : [...presets, preset],
      });
      broadcast({ type: 'settings', settings: settings.get() });
      break;
    }
    case 'preset.remove':
      await settings.update({ presets: settings.get().presets.filter((preset) => preset.id !== message.presetId) });
      broadcast({ type: 'settings', settings: settings.get() });
      break;
    case 'conversation.compact':
      await conversations.compact(findProject(message.projectId), message.conversationId, message.note ?? '');
      break;
    case 'conversation.fork': {
      const forked = await conversations.fork(message.projectId, message.conversationId);
      socket.send(encode({ type: 'conversation.opened', ...forked }));
      break;
    }
    case 'queue.remove':
      await conversations.removeQueued(message.projectId, message.conversationId, message.queuedId);
      break;
    case 'queue.edit':
      if (message.text?.trim() === '') {
        throw new Error('Write a message first.');
      }
      await conversations.editQueued(message.projectId, message.conversationId, message.queuedId, {
        text: message.text,
        moveUp: message.moveUp ?? false,
      });
      break;
    case 'approval.answer':
      conversations.answerApproval(message.approvalId, message.allow);
      break;
    case 'question.answer':
      conversations.answerQuestion(message.questionId, message.answers);
      break;
  }
}

// What is known about a connection for as long as it lasts.
interface SocketData {
  // True for a client on this computer. Only those may manage remote access.
  local: boolean;
  // The paired device behind a connection from elsewhere.
  deviceId: string | undefined;
}
const LOCAL_SOCKET: SocketData = { local: true, deviceId: undefined };

// Who a save comes from: this computer, or the paired device.
function savedBy(data: SocketData): string {
  return data.local ? COMPUTER : (data.deviceId ?? 'unknown device');
}
// Open connections of paired devices, so removing a device also disconnects it.
const remoteSockets = new Set<ServerWebSocket<SocketData>>();

// The paired device that started each conversation's latest turn, to stop that
// work when the device loses Full access. A turn started here forgets it.
const turnStartedBy = new Map<string, string>();
function noteTurn(data: SocketData, conversationId: string): void {
  if (data.deviceId === undefined) {
    turnStartedBy.delete(conversationId);
  } else {
    turnStartedBy.set(conversationId, data.deviceId);
  }
}

// A device that lost Full access: what it started stops, and the workflows it
// saved wait for review on the computer. Conversations stay.
async function withdrawFullAccess(deviceId: string): Promise<void> {
  for (const [conversationId, startedBy] of turnStartedBy) {
    if (startedBy === deviceId) {
      conversations.stop(conversationId);
      turnStartedBy.delete(conversationId);
    }
  }
  for (const project of store.list()) {
    await workflows.pause(project.id, deviceId);
  }
}

// ENDJOY_BIND opens the daemon to other devices: the address of one network
// interface, or 0.0.0.0 for all. Left unset, only this computer can connect.
const bindAddress = process.env['ENDJOY_BIND'] ?? '127.0.0.1';
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const previews = new PreviewProxies(bindAddress);
const PairBody = z.object({ code: z.string(), name: z.string() });
// The built web client, served to devices that open the daemon's address in a
// browser. It is looked for where ENDJOY_CLIENT_DIR says, then in a `client`
// folder beside the daemon program (the installed app), then in the repository's
// `dist` (running from source).
const CLIENT_DIR =
  [
    process.env['ENDJOY_CLIENT_DIR'],
    join(dirname(process.execPath), 'client'),
    resolve(import.meta.dir, '../../dist'),
  ].find((folder) => folder !== undefined && existsSync(join(folder, 'index.html'))) ?? '';

async function serveClient(pathname: string): Promise<Response> {
  if (CLIENT_DIR === '') {
    return new Response('The web client is not installed with this daemon.', { status: 404 });
  }
  const file = resolve(CLIENT_DIR, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (file.startsWith(CLIENT_DIR + sep) && (await Bun.file(file).exists())) {
    return new Response(Bun.file(file));
  }
  return new Response('Not found', { status: 404 });
}

function remoteMessage(): ServerMessage {
  const addresses =
    bindAddress === '127.0.0.1'
      ? []
      : Object.values(networkInterfaces())
          .flatMap((entries) => entries ?? [])
          .filter(
            (entry) =>
              entry.family === 'IPv4' &&
              !entry.internal &&
              (bindAddress === '0.0.0.0' || entry.address === bindAddress),
          )
          .map((entry) => `http://${entry.address}:${server.port}`);
  return {
    type: 'remote',
    remote: { addresses, devices: devices.list(), pairing: devices.activePairing() },
  };
}

const server = Bun.serve({
  hostname: bindAddress,
  port: Number(process.env['ENDJOY_PORT'] ?? DAEMON_PORT),
  async fetch(request, bunServer) {
    const url = new URL(request.url);
    // Previews come first: a previewed page has an origin of its own ("null"),
    // and only reads files, behind a token.
    if (request.method === 'GET') {
      const preview = await servePreview(url.pathname);
      if (preview) {
        return preview;
      }
    }
    const local = LOOPBACK.has(bunServer.requestIP(request)?.address ?? '');
    // A page may talk to the daemon if it is one of our own clients, or if the
    // daemon itself served it (same host as the request).
    const origin = request.headers.get('origin');
    // A sandboxed page sends "null", which is no URL.
    const sameHost = origin !== null && URL.canParse(origin) && new URL(origin).host === request.headers.get('host');
    if (origin !== null && !ALLOWED_ORIGINS.has(origin) && !sameHost) {
      return new Response('Origin not allowed', { status: 403 });
    }
    // A tool call forwarded by an agent's bridge: POST /tools/<token>. Agents run
    // on this computer, so the call never comes from elsewhere.
    const token = TOOL_PATH.exec(url.pathname)?.[1];
    if (token !== undefined && request.method === 'POST') {
      if (!local) {
        return new Response('Forbidden', { status: 403 });
      }
      try {
        const text = await callTool(token, await request.json());
        return text === undefined
          ? Response.json({ error: 'This conversation is no longer running.' }, { status: 404 })
          : Response.json({ text });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    // A device sends the code shown on this computer and gets its token back.
    if (url.pathname === '/pair' && request.method === 'POST') {
      const body = PairBody.safeParse(await request.json().catch(() => undefined));
      const deviceToken = body.success ? await devices.pair(body.data.code, body.data.name) : undefined;
      broadcast(remoteMessage());
      return deviceToken === undefined
        ? Response.json({ error: 'That code is wrong or has expired.' }, { status: 401 })
        : Response.json({ token: deviceToken });
    }
    if (request.headers.get('upgrade') === 'websocket') {
      // Anything not on this computer must show the token of a paired device.
      const deviceId = local ? undefined : devices.check(url.searchParams.get('token'));
      if (!local && deviceId === undefined) {
        return new Response('Pair this device first', { status: 401 });
      }
      return bunServer.upgrade(request, { data: { local, deviceId } })
        ? undefined
        : new Response('Upgrade failed', { status: 400 });
    }
    return serveClient(url.pathname);
  },
  websocket: {
    data: LOCAL_SOCKET,
    // Room for a 20 MB attachment once it is encoded as base64 inside a message.
    maxPayloadLength: 32 * 1024 * 1024,
    open(socket: ServerWebSocket<SocketData>) {
      if (!socket.data.local) {
        remoteSockets.add(socket);
      }
      socket.subscribe(CLIENTS_TOPIC);
      socket.send(encode(projectsMessage()));
      socket.send(encode({ type: 'agents', agents: listAgents() }));
      socket.send(encode(accountsMessage()));
      socket.send(encode({ type: 'settings', settings: settings.get() }));
      socket.send(encode({ type: 'access', access: accessOf(socket.data), home: homedir() }));
    },
    close(socket: ServerWebSocket<SocketData>) {
      remoteSockets.delete(socket);
    },
    message(socket: ServerWebSocket<SocketData>, data) {
      const message = parseMessage(ClientMessageSchema, data.toString());
      if (!message) {
        socket.send(encode({ type: 'error', message: 'Unknown message.' }));
        return;
      }
      admit(socket.data, message)
        .then(async (admitted) => handle(socket, admitted))
        .catch((error: unknown) => {
        socket.send(
          encode({ type: 'error', message: error instanceof Error ? error.message : String(error) }),
        );
      });
    },
  },
});

// Started by the desktop app: stop when the app goes away, even if it crashed.
// Tool servers run in process groups of their own, so they would outlive the daemon.
process.on('exit', () => {
  projectTools.stopAll();
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    process.exit(0);
  });
}

if (process.env['ENDJOY_EXIT_WITH_PARENT']) {
  process.stdin.on('end', () => {
    process.exit(0);
  });
  process.stdin.resume();
}

setToolBaseUrl(`http://127.0.0.1:${server.port}`);
await workflows.startScheduler();
await conversations.armWaiting(store.list());

process.stdout.write(`endjoy daemon on ws://${bindAddress}:${server.port}, data in ${dataDir()}\n`);
