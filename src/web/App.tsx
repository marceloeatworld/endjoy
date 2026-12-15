import { useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { z } from 'zod';

import { AccountAgentSchema, LABEL_COLORS, MAX_PRESET_NAME, SECRET_NAME } from '../shared/protocol.ts';
import type {
  Account,
  AgentId,
  AgentInfo,
  AgentOptions,
  AgentSettings,
  AgentUsage,
  Attachment,
  Choice,
  ClientMessage,
  Conversation,
  ConversationEvent,
  ConversationStatus,
  Label,
  Note,
  Mention,
  FoundLine,
  Preset,
  Project,
  Workflow,
} from '../shared/protocol.ts';
import { AccountsPanel } from './Accounts.tsx';
import { describePreset, SettingsPanel } from './Settings.tsx';
import { Changes, DiffView, FileEditor, FilesSection } from './Files.tsx';
import { Reply } from './Markdown.tsx';
import { OutputView, Preview, ProcessList } from './Processes.tsx';
import { ToolGallery, ToolList, ToolView, YourTools } from './Tools.tsx';
import { AccessContext, mayApprove } from './access.ts';
import { useNotifications } from './notifications.ts';
import { QuietMenu } from './Settings.tsx';
import { LEVEL_NAMES } from './Remote.tsx';
import { PairScreen, RemotePanel } from './Remote.tsx';
import { docKey, isRemoteClient, skillsKey, useDaemon, usageKey } from './useDaemon.ts';
import { Gallery } from './Gallery.tsx';
import { ImportPast } from './ImportPast.tsx';
import { highlightNotes, NOTE_HIGHLIGHT, noteAt } from './highlightNotes.ts';
import { NoteCard, noteForReply, NotesList } from './Notes.tsx';
import { findSecret } from './secretPaste.ts';
import type { FoundSecret } from './secretPaste.ts';
import { shortcutOf } from './shortcuts.ts';
import { ScheduledPanel, WorkflowEditor, WorkflowList } from './Workflows.tsx';
import type { OpenConversation } from './useDaemon.ts';

type Send = (message: ClientMessage) => void;

type Filter = 'active' | 'needs-you' | 'working' | 'completed' | 'pinned' | 'snoozed';

// How often the screen re-checks the clock, so snoozed conversations come back on time.
const CLOCK_MS = 30_000;

function isSnoozed(conversation: Conversation, now: number): boolean {
  return conversation.snoozedUntil !== undefined && Date.parse(conversation.snoozedUntil) > now;
}

const FILTERS: Array<{
  id: Filter;
  label: string;
  matches: (conversation: Conversation, now: number) => boolean;
}> = [
  {
    id: 'active',
    label: 'Active',
    matches: (conversation, now) => !conversation.completed && !isSnoozed(conversation, now),
  },
  {
    id: 'needs-you',
    label: 'Needs you',
    matches: (conversation) => conversation.status === 'needs-input',
  },
  {
    id: 'working',
    label: 'Working',
    matches: (conversation) =>
      conversation.status === 'working' || conversation.status === 'watching' || conversation.status === 'waiting',
  },
  { id: 'completed', label: 'Completed', matches: (conversation) => conversation.completed },
  { id: 'pinned', label: 'Pinned', matches: (conversation) => conversation.pinned },
  { id: 'snoozed', label: 'Snoozed', matches: isSnoozed },
];

function statusLabel(conversation: Conversation): string {
  if (conversation.completed) {
    return 'Completed';
  }
  if (conversation.status === 'out-of-usage' && conversation.resumeAt !== undefined) {
    return `Out of usage · resumes ${new Date(conversation.resumeAt).toLocaleString()}`;
  }
  return STATUS_LABELS[conversation.status];
}

const SECTION_LABELS = {
  conversations: 'Chats',
  files: 'Files',
  changes: 'Changes',
  workflows: 'Workflows',
  notes: 'Notes',
  processes: 'Processes',
  tools: 'Tools',
};

const STATUS_LABELS: Record<ConversationStatus, string> = {
  ready: '',
  waiting: 'Waiting',
  working: 'Working',
  watching: 'Watching',
  'needs-input': 'Needs you',
  'out-of-usage': 'Out of usage',
  stopped: 'Stopped',
  failed: 'Failed',
};

// Inbox groups, in the order they are listed. A conversation goes in the first one it fits.
const INBOX_GROUPS: Array<{ label: string; matches: (conversation: Conversation) => boolean }> = [
  { label: 'Pinned', matches: (conversation) => conversation.pinned },
  { label: 'Needs you', matches: (conversation) => conversation.status === 'needs-input' },
  { label: 'Failed', matches: (conversation) => conversation.status === 'failed' },
  { label: 'Unread', matches: (conversation) => conversation.unread },
  {
    label: 'Working',
    matches: (conversation) =>
      conversation.status === 'working' || conversation.status === 'watching' || conversation.status === 'waiting',
  },
  { label: 'Ready', matches: () => true },
];

function needsAttention(conversation: Conversation, now: number): boolean {
  return (
    !conversation.completed &&
    !isSnoozed(conversation, now) &&
    (conversation.status === 'needs-input' || conversation.unread)
  );
}

const SECTIONS_WITHOUT_TOOLS = ['conversations', 'files', 'changes', 'workflows', 'notes', 'processes'] as const;
// The project's tools open only where agent requests can be approved.
const SECTIONS = [...SECTIONS_WITHOUT_TOOLS, 'tools'] as const;

export function App() {
  const { state, send, closeConversation, dropAttachments, closeFile } = useDaemon();
  useNotifications(
    state.conversations,
    state.projects,
    state.open?.conversation.id,
    state.settings?.quietUntil,
    openConversation,
  );
  // Which part of the open project the sidebar lists.
  const [section, setSection] = useState<(typeof SECTIONS)[number]>(
    'conversations',
  );
  // The tool open beside the Tools list.
  const [toolSlug, setToolSlug] = useState<string | undefined>();
  // Counts drafts put in the new conversation's box from elsewhere, so it reads them again.
  const [newComposer, setNewComposer] = useState(0);
  // The tool gallery, open for this project.
  const [toolGallery, setToolGallery] = useState<string | undefined>();

  // Opens a new conversation of the project with this in its message box.
  function askInNew(targetProjectId: string, text: string) {
    // The new conversation's message box reads its draft when it opens. Text
    // already waiting there stays, below.
    const key = `${DRAFT_PREFIX}new:${targetProjectId}`;
    const waiting = localStorage.getItem(key)?.trim() ?? '';
    localStorage.setItem(key, waiting === '' || waiting === text.trim() ? text : `${text}\n\n${waiting}`);
    setNewComposer(newComposer + 1);
    setToolSlug(undefined);
    setSection('conversations');
    closeConversation();
  }
  // A panel that takes the main pane: paired devices or saved accounts.
  // The line Find in project opened, selected in the editor once its file shows.
  const [jump, setJump] = useState<FoundLine | undefined>();
  // The doc just archived, for Undo in Files.
  const [archivedNotice, setArchivedNotice] = useState<{ projectId: string; path: string } | undefined>();
  const [panel, setPanel] = useState<'devices' | 'accounts' | 'settings' | 'scheduled' | 'tools' | undefined>();
  // On a narrow screen only one pane fits. True once the user asked for a new
  // conversation, so the message box shows instead of the list.
  const [composing, setComposing] = useState(false);
  // Where a new conversation works: '' for the project folder, or a worktree's name.
  const [worktree, setWorktree] = useState('');
  // What the Processes pane shows: a running site, or a process's output.
  const [preview, setPreview] = useState<{ address: string } | { processId: string } | undefined>();
  // The workflow open in the editor, or 'new' for one not saved yet.
  const [editing, setEditing] = useState<Workflow | 'new' | undefined>();
  // The workflow gallery, shown in place of the workflow editor.
  const [gallery, setGallery] = useState(false);
  const [projectId, setProjectId] = useState<string | undefined>();
  const [showInbox, setShowInbox] = useState(false);
  // The project whose past conversations Settings asked to import, counted so
  // each ask opens the chooser afresh.
  const [importAsked, setImportAsked] = useState<{ projectId: string; count: number } | undefined>();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, CLOCK_MS);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const [chosenAgent, setChosenAgent] = useState<AgentId>('claude');
  const [newSettings, setNewSettings] = useState<Partial<Record<AgentId, AgentSettings>>>({});
  const installed = state.agents.filter((agent) => agent.installed);
  // Fall back to an installed agent when the chosen one is not on this computer.
  const agent = installed.find((candidate) => candidate.id === chosenAgent) ?? installed[0];
  const project = state.projects.find((candidate) => candidate.id === projectId);
  const openId = state.open?.conversation.id;
  // The process whose output is open. Gone from the list, its pane closes.
  const watched =
    preview !== undefined && 'processId' in preview && section === 'processes' && project
      ? state.processes[project.id]?.find((entry) => entry.id === preview.processId)
      : undefined;
  const openTool =
    toolSlug !== undefined && project ? state.tools[project.id]?.find((tool) => tool.slug === toolSlug) : undefined;
  const showsFile =
    (state.file !== undefined && section === 'files') ||
    (state.diff !== undefined && section === 'changes') ||
    ((editing !== undefined || gallery) && section === 'workflows') ||
    (preview !== undefined && section === 'processes') ||
    (toolSlug !== undefined && section === 'tools') ||
    toolGallery !== undefined ||
    panel !== undefined;
  const everything = state.projects.flatMap((candidate) => state.conversations[candidate.id] ?? []);

  // Every project's list is kept loaded, for the Inbox and the counts. The daemon
  // sends changes on its own afterwards; this asks once per connection and project.
  const projectIds = state.projects.map((candidate) => candidate.id).join(' ');
  useEffect(() => {
    if (!state.connected || projectIds === '') {
      return;
    }
    for (const id of projectIds.split(' ')) {
      send({ type: 'conversations.list', projectId: id });
    }
  }, [state.connected, projectIds, send]);

  // The open project's git state says whether worktrees are possible and which exist.
  useEffect(() => {
    if (state.connected && projectId !== undefined) {
      send({ type: 'git.status', projectId });
      send({ type: 'notes.list', projectId });
      if (state.access === 'computer') {
        send({ type: 'imports.find', projectId });
      }
    }
  }, [state.connected, projectId, send, state.access]);

  // After a reconnection the daemon no longer knows which conversation is open here.
  const view = useRef({ projectId, openId });
  useEffect(() => {
    view.current = { projectId, openId };
  }, [projectId, openId]);
  useEffect(() => {
    const shown = view.current;
    if (state.connected && shown.projectId !== undefined && shown.openId !== undefined) {
      send({ type: 'conversation.open', projectId: shown.projectId, conversationId: shown.openId });
    }
  }, [state.connected, send]);

  // Narrow screens: back from whatever is open to the lists.
  function showLists() {
    closeConversation();
    closeFile();
    setEditing(undefined);
    setPreview(undefined);
    setPanel(undefined);
    setComposing(false);
  }

  function selectProject(id: string) {
    setToolGallery(undefined);
    closeConversation();
    setComposing(false);
    setWorktree('');
    closeFile();
    setShowInbox(false);
    setProjectId(id);
  }

  // Shows one part of the open project in the sidebar.
  function chooseSection(name: (typeof SECTIONS)[number]) {
    setSection(name);
    setPreview(undefined);
    setToolSlug(undefined);
    setToolGallery(undefined);
    setEditing(undefined);
    closeFile();
  }

  // Secrets are kept and offered only on the computer endjoy runs on.
  const handlesSecrets = state.access === 'computer' && !isRemoteClient;
  function secretNamesOf(id: string): Array<string> | undefined {
    return handlesSecrets ? (state.secrets[id] ?? []).map((secret) => secret.name) : undefined;
  }
  useEffect(() => {
    if (state.connected && handlesSecrets && projectId !== undefined) {
      send({ type: 'secrets.list', projectId });
    }
  }, [state.connected, handlesSecrets, projectId, send]);

  // Keys that work anywhere in the window; see Settings > Keyboard shortcuts.
  const [shortcutsAsked, setShortcutsAsked] = useState(0);
  const onShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const action = shortcutOf(event);
    if (action === undefined) {
      return;
    }
    if (action.kind === 'project') {
      const target = state.projects[action.index];
      if (target !== undefined) {
        event.preventDefault();
        setPanel(undefined);
        selectProject(target.id);
      }
    } else if (action.kind === 'section') {
      const name = (mayApprove(state.access) ? SECTIONS : SECTIONS_WITHOUT_TOOLS)[action.index];
      if (name !== undefined && project !== undefined) {
        event.preventDefault();
        setShowInbox(false);
        chooseSection(name);
      }
    } else if (action.kind === 'settings') {
      event.preventDefault();
      setPanel(panel === 'settings' ? undefined : 'settings');
    } else if (action.kind === 'shortcuts') {
      event.preventDefault();
      setPanel('settings');
      setShortcutsAsked((count) => count + 1);
    } else if (state.open !== undefined && state.access !== 'view') {
      event.preventDefault();
      const shown = state.open.conversation;
      send({
        type: 'conversation.update',
        projectId: shown.projectId,
        conversationId: shown.id,
        completed: !shown.completed,
      });
    }
  });
  useEffect(() => {
    window.addEventListener('keydown', onShortcut);
    return () => {
      window.removeEventListener('keydown', onShortcut);
    };
  }, []);
  useEffect(() => {
    if (shortcutsAsked > 0) {
      document.getElementById('keyboard-shortcuts')?.scrollIntoView({ block: 'start' });
    }
  }, [shortcutsAsked]);

  function openConversation(conversation: Conversation) {
    setProjectId(conversation.projectId);
    // A panel takes the main pane; the conversation asked for replaces it.
    setPanel(undefined);
    setToolGallery(undefined);
    send({
      type: 'conversation.open',
      projectId: conversation.projectId,
      conversationId: conversation.id,
    });
  }

  // On another device, nothing can load until it is paired and connected.
  if (isRemoteClient && !state.connected) {
    return <PairScreen />;
  }

  const mainOpen = state.open !== undefined || showsFile || composing;

  return (
    <AccessContext value={state.access}>
    <div className={mainOpen ? 'layout main-open' : 'layout'}>
      <aside>
        <header>
          <h1>endjoy</h1>
          <span className={state.connected ? 'status on' : 'status'}>
            {state.connected ? 'Connected' : 'Waiting for the daemon'}
          </span>
          {state.access !== 'computer' && state.access !== 'full' && (
            <span
              className="badge"
              title="Set on the computer endjoy runs on, in Devices."
            >
              {LEVEL_NAMES[state.access]}
            </span>
          )}
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setPanel('accounts');
            }}
          >
            Accounts
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setPanel('settings');
            }}
          >
            Settings
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setPanel('scheduled');
            }}
          >
            Scheduled
          </button>
          {mayApprove(state.access) && (
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setPanel('tools');
              }}
            >
              Tools
            </button>
          )}
          <QuietMenu until={state.settings?.quietUntil} send={send} />
          {!isRemoteClient && (
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setPanel('devices');
              }}
            >
              Devices
            </button>
          )}
        </header>
        <button
          type="button"
          className={showInbox ? 'inbox selected' : 'inbox'}
          onClick={() => {
            setShowInbox(true);
          }}
        >
          Inbox ({everything.filter((conversation) => needsAttention(conversation, now)).length})
        </button>
        <Projects
          projects={state.projects}
          selectedId={showInbox ? undefined : projectId}
          connected={state.connected}
          home={state.home}
          suggestions={state.folderSuggestions}
          onSelect={selectProject}
          send={send}
        />
        {showInbox && (
          <Inbox
            projects={state.projects}
            conversations={everything.filter((conversation) => !isSnoozed(conversation, now))}
            openId={openId}
            onOpen={openConversation}
          />
        )}
        {!showInbox && project && (
          <div className="tabs">
            {(mayApprove(state.access) ? SECTIONS : SECTIONS_WITHOUT_TOOLS).map((name) => (
              <button
                key={name}
                type="button"
                className={section === name ? 'selected' : ''}
                onClick={() => {
                  chooseSection(name);
                }}
              >
                {SECTION_LABELS[name]}
              </button>
            ))}
          </div>
        )}
        {!showInbox && project && section === 'tools' && (
          <ToolList
            key={project.id}
            projectId={project.id}
            tools={state.tools[project.id]}
            openSlug={toolSlug}
            onOpen={setToolSlug}
            onNewTool={(text) => {
              askInNew(project.id, text);
            }}
            onGallery={() => {
              setToolSlug(undefined);
              setToolGallery(project.id);
            }}
            send={send}
          />
        )}
        {!showInbox && project && section === 'files' && (
          <FilesSection
            key={project.id}
            projectId={project.id}
            pins={project.pins}
            docsMeta={state.docsMeta[project.id]}
            archivedFound={state.archivedFound}
            archivedNotice={archivedNotice?.projectId === project.id ? archivedNotice.path : undefined}
            onNoticeDone={() => {
              setArchivedNotice(undefined);
            }}
            folders={state.folders}
            openFile={state.file}
            found={state.found}
            onOpenLine={(line) => {
              setJump(line);
              send({ type: 'files.read', projectId: project.id, doc: line.doc, path: line.path });
            }}
            send={send}
          />
        )}
        {!showInbox && project && section === 'workflows' && (
          <WorkflowList
            key={project.id}
            projectId={project.id}
            workflows={state.workflows[project.id]}
            editingId={editing === 'new' ? undefined : editing?.id}
            agents={state.agents}
            presets={state.settings?.presets ?? []}
            onEdit={(workflow) => {
              setGallery(false);
              setEditing(workflow);
            }}
            onGallery={() => {
              setEditing(undefined);
              setGallery(true);
            }}
            onRan={() => {
              setEditing(undefined);
              setSection('conversations');
            }}
            send={send}
          />
        )}
        {!showInbox && project && section === 'notes' && (
          <NotesList
            key={project.id}
            projectId={project.id}
            notes={state.notes[project.id] ?? []}
            conversations={state.conversations[project.id] ?? []}
            onOpenConversation={(conversation) => {
              setSection('conversations');
              openConversation(conversation);
            }}
            send={send}
            readOnly={state.access === 'view'}
            now={now}
          />
        )}
        {!showInbox && project && section === 'processes' && (
          <ProcessList
            key={project.id}
            projectId={project.id}
            processes={state.processes[project.id]}
            onPreview={(address) => {
              setPreview({ address });
            }}
            onOutput={(processId) => {
              setPreview({ processId });
            }}
            send={send}
          />
        )}
        {!showInbox && project && section === 'changes' && (
          <Changes
            key={project.id}
            projectId={project.id}
            revision={state.revisions[project.id] ?? 0}
            status={state.git[project.id]}
            openPath={state.diff?.path}
            send={send}
          />
        )}
        {!showInbox && project && section === 'conversations' && (
          <ConversationList
            now={now}
            conversations={state.conversations[project.id] ?? []}
            openId={openId}
            onNew={() => {
              closeConversation();
              setComposing(true);
            }}
            onOpen={openConversation}
            send={send}
          />
        )}
        {!showInbox && project && section === 'conversations' && state.access === 'computer' && (
          <ImportPast
            key={`${project.id}:${importAsked?.projectId === project.id ? importAsked.count : 0}`}
            projectId={project.id}
            imports={state.imports[project.id]}
            asked={importAsked?.projectId === project.id}
            send={send}
          />
        )}
        {state.error !== '' && <p className="error">{state.error}</p>}
      </aside>
      <main>
        <button type="button" className="back" onClick={showLists}>
          Back
        </button>
        {panel === 'devices' && (
          <RemotePanel
            remote={state.remote}
            onClose={() => {
              setPanel(undefined);
            }}
            send={send}
          />
        )}
        {panel === 'settings' && (
          <SettingsPanel
            settings={state.settings}
            agents={state.agents}
            secrets={
              project !== undefined && handlesSecrets
                ? { project, list: state.secrets[project.id] ?? [], revealed: state.revealed }
                : undefined
            }
            onClose={() => {
              setPanel(undefined);
            }}
            onImport={
              project !== undefined && state.access === 'computer'
                ? () => {
                    send({ type: 'imports.find', projectId: project.id });
                    setPanel(undefined);
                    setShowInbox(false);
                    setSection('conversations');
                    setImportAsked((asked) => ({ projectId: project.id, count: (asked?.count ?? 0) + 1 }));
                  }
                : undefined
            }
            send={send}
          />
        )}
        {panel === 'scheduled' && (
          <ScheduledPanel
            projects={state.projects}
            workflows={state.workflows}
            onOpen={(workflow) => {
              selectProject(workflow.projectId);
              setSection('workflows');
              setEditing(workflow);
              setPanel(undefined);
            }}
            onRan={(ranIn) => {
              selectProject(ranIn);
              setSection('conversations');
              setPanel(undefined);
            }}
            onClose={() => {
              setPanel(undefined);
            }}
            send={send}
          />
        )}
        {panel === 'tools' && (
          <YourTools
            projects={state.projects}
            tools={state.tools}
            onOpen={(toolProjectId, slug) => {
              selectProject(toolProjectId);
              setSection('tools');
              setToolSlug(slug);
              setPanel(undefined);
            }}
            onNewTool={(toolProjectId) => {
              selectProject(toolProjectId);
              setPanel(undefined);
              askInNew(toolProjectId, 'Make a tool that ');
            }}
            onGallery={() => {
              setPanel(undefined);
              setToolGallery(projectId ?? state.projects[0]?.id);
            }}
            onClose={() => {
              setPanel(undefined);
            }}
            send={send}
          />
        )}
        {toolGallery !== undefined && panel === undefined && (
          <ToolGallery
            projects={state.projects}
            projectId={toolGallery}
            agentName={agent?.name}
            onEditFirst={(toolProjectId, text) => {
              setToolGallery(undefined);
              selectProject(toolProjectId);
              askInNew(toolProjectId, text);
            }}
            onMake={(toolProjectId, text) => {
              if (!agent) {
                return;
              }
              setToolGallery(undefined);
              selectProject(toolProjectId);
              setSection('conversations');
              send({
                type: 'conversation.start',
                projectId: toolProjectId,
                agent: agent.id,
                text,
                settings: newSettings[agent.id],
              });
            }}
            onClose={() => {
              setToolGallery(undefined);
            }}
          />
        )}
        {panel === 'accounts' && (
          <AccountsPanel
            accounts={state.accounts}
            signIns={state.signIns}
            signedIn={state.signedIn}
            onClose={() => {
              setPanel(undefined);
            }}
            send={send}
          />
        )}
        {!project && panel === undefined && (
          <p className="empty">Choose a project, or add a folder, to start.</p>
        )}
        {project && gallery && section === 'workflows' && (
          <Gallery
            key={project.id}
            projectId={project.id}
            workflows={state.workflows[project.id]}
            onOpen={(workflow) => {
              setGallery(false);
              setEditing(workflow);
            }}
            onClose={() => {
              setGallery(false);
            }}
            send={send}
          />
        )}
        {project && !gallery && editing !== undefined && section === 'workflows' && (
          <WorkflowEditor
            key={editing === 'new' ? 'new' : editing.id}
            projectId={project.id}
            workflow={
              editing === 'new'
                ? undefined
                : (state.workflows[project.id]?.find((workflow) => workflow.id === editing.id) ?? editing)
            }
            collections={[
              ...new Set((state.workflows[project.id] ?? []).flatMap((workflow) => workflow.collection ?? [])),
            ]}
            agents={state.agents}
            presets={state.settings?.presets ?? []}
            onClose={() => {
              setEditing(undefined);
            }}
            send={send}
          />
        )}
        {openTool !== undefined && project && section === 'tools' && (
          <ToolView
            key={`${project.id}/${openTool.slug}`}
            projectId={project.id}
            tool={openTool}
            opened={openTool.address === undefined ? undefined : state.previews[openTool.address]}
            output={state.toolOutput}
            onAsk={(text) => {
              askInNew(project.id, text);
            }}
            onClose={() => {
              setToolSlug(undefined);
            }}
            send={send}
          />
        )}
        {preview !== undefined && 'address' in preview && section === 'processes' && project && (
          <Preview
            key={preview.address}
            projectId={project.id}
            address={preview.address}
            opened={state.previews[preview.address]}
            onClose={() => {
              setPreview(undefined);
            }}
            send={send}
          />
        )}
        {watched && project && (
          <OutputView
            key={watched.id}
            projectId={project.id}
            processId={watched.id}
            command={watched.command}
            output={state.output}
            onClose={() => {
              setPreview(undefined);
            }}
            send={send}
          />
        )}
        {state.diff && section === 'changes' && <DiffView diff={state.diff} />}
        {state.file && section === 'files' && (
          <FileEditor
            key={`${String(state.file.doc)}:${state.file.path}:${state.file.mtime}`}
            file={state.file}
            docsMeta={state.docsMeta[state.file.projectId]}
            onArchived={(path) => {
              if (state.file !== undefined) {
                setArchivedNotice({ projectId: state.file.projectId, path });
              }
            }}
            pinned={(project?.pins ?? []).some(
              (pin) => pin.doc === state.file?.doc && pin.path === state.file.path,
            )}
            versions={state.versions}
            version={state.version}
            threads={state.file.doc ? state.comments[docKey(state.file.projectId, state.file.path)] : undefined}
            agents={state.agents.filter((agent) => agent.installed)}
            conversations={state.conversations[state.file.projectId] ?? []}
            onOpenConversation={(conversation) => {
              setSection('conversations');
              openConversation(conversation);
            }}
            line={
              jump?.doc === state.file.doc && jump.path === state.file.path ? jump.line : undefined
            }
            send={send}
          />
        )}
        {project && !state.open && !showsFile && (
          <section className="conversation">
            <div className="events">
              <p className="empty">New conversation in {project.name}. Say what you want done.</p>
            </div>
            {state.git[project.id]?.repo === true && (
              <div className="agents">
                <input
                  aria-label="Worktree"
                  list="worktrees"
                  placeholder="Works in the project folder. Type a name to use a worktree."
                  value={worktree}
                  onChange={(event) => {
                    setWorktree(event.target.value);
                  }}
                />
                <datalist id="worktrees">
                  {(state.git[project.id]?.worktrees ?? []).map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </div>
            )}
            <AgentBar
              agents={installed}
              options={state.options}
              usage={state.usage}
              agentId={agent?.id}
              accounts={state.accounts}
              accountId={agent ? project.accounts[agent.id] : undefined}
              onAccount={(accountId) => {
                const accountAgent = AccountAgentSchema.safeParse(agent?.id);
                if (accountAgent.success) {
                  send({
                    type: 'project.account',
                    projectId: project.id,
                    agent: accountAgent.data,
                    accountId: accountId ?? null,
                  });
                }
              }}
              onLimit={project.onLimit}
              onOnLimit={(onLimit) => {
                send({ type: 'project.onLimit', projectId: project.id, onLimit });
              }}
              settings={agent ? (newSettings[agent.id] ?? {}) : {}}
              onAgent={setChosenAgent}
              onSettings={(settings) => {
                if (agent) {
                  setNewSettings((previous) => ({ ...previous, [agent.id]: settings }));
                }
              }}
              presets={state.settings?.presets ?? []}
              onPreset={(preset) => {
                setChosenAgent(preset.agent);
                setNewSettings((previous) => ({ ...previous, [preset.agent]: preset.settings }));
              }}
              send={send}
            />
            <Composer
              key={`${project.id}:${String(newComposer)}`}
              placeholder={agent ? `Message ${agent.name}` : 'Install an agent first'}
              label="Send"
              disabled={!state.connected || !agent}
              draftKey={`new:${project.id}`}
              files={{
                projectId: project.id,
                attachments: state.attachments,
                send,
                drop: dropAttachments,
                secretNames: secretNamesOf(project.id),
              }}
              pickers={{
                agent: agent?.id,
                skills: agent ? state.skills[skillsKey(project.id, agent.id)] : undefined,
                results: state.mentionResults,
              }}
              onSend={(text, mentions) => {
                if (agent) {
                  send({
                    type: 'conversation.start',
                    projectId: project.id,
                    agent: agent.id,
                    text,
                    settings: newSettings[agent.id],
                    attachments: state.attachments,
                    mentions,
                    worktree: worktree.trim() === '' ? undefined : worktree.trim(),
                  });
                  dropAttachments();
                }
              }}
            />
          </section>
        )}
        {project && state.open && !showsFile && (
          <ConversationView
            key={state.open.conversation.id}
            open={state.open}
            agents={state.agents}
            options={state.options}
            usage={state.usage}
            accounts={state.accounts}
            projectAccounts={project.accounts}
            presets={state.settings?.presets ?? []}
            others={(state.conversations[project.id] ?? []).filter(
              (other) => other.id !== state.open?.conversation.id,
            )}
            projectPath={project.path}
            worktrees={state.git[project.id]?.repo === true ? state.git[project.id]?.worktrees : undefined}
            snoozed={isSnoozed(state.open.conversation, now)}
            skills={state.skills}
            mentionResults={state.mentionResults}
            files={{
              projectId: state.open.conversation.projectId,
              attachments: state.attachments,
              send,
              drop: dropAttachments,
              secretNames: secretNamesOf(state.open.conversation.projectId),
            }}
            send={send}
            onClose={closeConversation}
            notes={(state.notes[project.id] ?? []).filter((note) => note.conversationId === state.open?.conversation.id)}
          />
        )}
      </main>
    </div>
    </AccessContext>
  );
}

// The fields of a tool input that get a reading of their own. Others are listed as they are.
const ToolInputSchema = z.looseObject({
  file_path: z.string().optional(),
  path: z.string().optional(),
  notebook_path: z.string().optional(),
  command: z.string().optional(),
  description: z.string().optional(),
  old_string: z.string().optional(),
  new_string: z.string().optional(),
  content: z.string().optional(),
});
const SHOWN_APART = new Set(Object.keys(ToolInputSchema.shape));

interface ReadableInput {
  // One line for the step's title, or ''.
  hint: string;
  body: string;
}

function prefixLines(prefix: string, value: string): string {
  return value
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

function parseToolInput(input: string): z.infer<typeof ToolInputSchema> | undefined {
  try {
    return ToolInputSchema.safeParse(JSON.parse(input)).data;
  } catch {
    return undefined;
  }
}

// A tool's input as a person reads it. Agents send JSON such as
// {"file_path": ..., "old_string": ..., "new_string": ...}; known fields become
// a path, a command or before and after lines, and the rest a list of fields.
// Text that is not a JSON object is shown as it came.
function readableInput(input: string, projectPath: string): ReadableInput {
  const fields = parseToolInput(input);
  if (fields === undefined) {
    return { hint: '', body: input };
  }
  const reading = readFields(fields);
  // Paths inside the project read shorter from its folder.
  const inProject = `${projectPath.replace(/\/$/, '')}/`;
  return { hint: reading.hint.replaceAll(inProject, ''), body: reading.body.replaceAll(inProject, '') };
}

function readFields(fields: z.infer<typeof ToolInputSchema>): ReadableInput {
  const path = fields.file_path ?? fields.path ?? fields.notebook_path;
  const parts: Array<string> = [];
  if (fields.command !== undefined) {
    parts.push(`$ ${fields.command}`);
  }
  if (fields.old_string !== undefined && fields.new_string !== undefined) {
    parts.push(`${prefixLines('- ', fields.old_string)}\n${prefixLines('+ ', fields.new_string)}`);
  }
  if (fields.content !== undefined) {
    parts.push(fields.content);
  }
  const rest = Object.entries(fields)
    .filter(([key, value]) => !SHOWN_APART.has(key) && value !== undefined && value !== false)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  if (rest.length > 0) {
    parts.push(rest.join('\n'));
  }
  const hint = fields.description ?? fields.command ?? path ?? '';
  return {
    hint: hint.split('\n')[0] ?? '',
    body: [path ?? '', ...parts].filter((part) => part !== '').join('\n\n'),
  };
}

// The pasted-text blocks the message box adds for long pastes.
const PASTED_BLOCK = /<pasted-text n="(\d+)">\n([\s\S]*?)\n<\/pasted-text>/g;

// A message as the user sent it, with each long paste folded under its name.
function UserText({ text }: { text: string }) {
  const parts: Array<ReactNode> = [];
  let last = 0;
  for (const match of text.matchAll(PASTED_BLOCK)) {
    const [whole, number = '', content = ''] = match;
    parts.push(
      text.slice(last, match.index).trimEnd(),
      <details key={match.index} className="pasted">
        <summary>
          Pasted text {number} · {content.split('\n').length} lines
        </summary>
        {content}
      </details>,
    );
    last = match.index + whole.length;
  }
  parts.push(text.slice(last).trimStart());
  return <>{parts}</>;
}

// A paste longer than this becomes a card instead of message text.
const PASTE_LINES = 20;
const PASTE_CHARS = 2000;
const MAX_PASTES = 16;
const PASTE_PREVIEW_CHARS = 300;

const FULL_PERCENT = 100;
// From this much used, a limit is shown as a warning.
const NEARLY_OUT_PERCENT = 90;

// Shown on hover: the agent's cache of the conversation is tied to these two.
const CHANGE_COST_HINT =
  'Changing this in a conversation that already has messages makes the agent read its whole history again at full price.';

const FIELDS_WITHOUT_MODE = [
  { key: 'model', label: 'Model', list: 'models', hint: CHANGE_COST_HINT },
  { key: 'effort', label: 'Effort', list: 'efforts', hint: CHANGE_COST_HINT },
] as const;
const SETTING_FIELDS = [...FIELDS_WITHOUT_MODE, { key: 'mode', label: 'Permissions', list: 'modes', hint: '' }] as const;

// Whether two choices of model, effort, mode and speed are the same; a missing field is the agent's default.
function sameSettings(left: AgentSettings, right: AgentSettings): boolean {
  return (
    left.model === right.model &&
    left.effort === right.effort &&
    left.mode === right.mode &&
    left.speed === right.speed
  );
}

// The name an agent gives a speed, such as Fast.
function speedName(options: Partial<Record<AgentId, AgentOptions>>, agent: AgentId, speed: string): string {
  return options[agent]?.speeds?.find((choice) => choice.id === speed)?.name ?? speed;
}

// The lightning bolt after an agent or preset set to a speed above Standard.
function SpeedMark(props: { name: string }) {
  return (
    <svg className="speedMark" viewBox="0 0 16 16" width="12" height="12" role="img" aria-label={props.name}>
      <title>{props.name}</title>
      <path d="M9.5 1 3 9.2h4.2L6.3 15l6.7-8.4H8.7z" fill="currentColor" />
    </svg>
  );
}

// The speeds beyond Standard a model offers. With the agent's default model,
// whichever that is, every speed of the agent is offered.
function speedsOf(offered: AgentOptions | undefined, model: string | undefined): Array<Choice> {
  const all = offered?.speeds ?? [];
  const chosen = offered?.models.find((candidate) => candidate.id === model);
  return chosen ? all.filter((speed) => chosen.speeds?.includes(speed.id)) : all;
}

// Chooses the agent for the next message and, where the agent offers them, its
// model, effort and permission mode. "Default" leaves the choice to the agent.
function AgentBar(props: {
  agents: Array<AgentInfo>;
  options: Partial<Record<AgentId, AgentOptions>>;
  usage: Record<string, AgentUsage>;
  agentId: AgentId | undefined;
  // Saved accounts of every agent, and the one whose usage is shown: undefined
  // for the agent's default sign-in.
  accounts: Array<Account>;
  accountId: string | undefined;
  // Set where the account can be chosen. It picks the project's account for the agent.
  onAccount?: (accountId: string | undefined) => void;
  // What the project does at a usage limit, and how to change it. Shown with the account picker.
  onLimit?: Project['onLimit'];
  onOnLimit?: (onLimit: Project['onLimit']) => void;
  settings: AgentSettings;
  onAgent: (id: AgentId) => void;
  onSettings: (settings: AgentSettings) => void;
  // Saved presets, and how one is applied: it picks the agent and its settings.
  presets: Array<Preset>;
  onPreset: (preset: Preset) => void;
  send: Send;
}) {
  const access = useContext(AccessContext);
  const { agentId, accountId, send } = props;
  // The name of the preset being saved, or undefined while the form is closed.
  const [presetName, setPresetName] = useState<string | undefined>(undefined);
  const saved = props.accounts.filter((account) => account.agent === agentId);
  const offered = agentId ? props.options[agentId] : undefined;
  const loaded = offered !== undefined;
  const speeds = speedsOf(offered, props.settings.model);

  useEffect(() => {
    if (agentId !== undefined && !loaded) {
      send({ type: 'agent.options', agent: agentId });
    }
  }, [agentId, loaded, send]);

  // Usage changes with every request, so it is asked again each time an agent is picked.
  useEffect(() => {
    if (agentId !== undefined) {
      send({ type: 'agent.usage', agent: agentId, accountId });
    }
  }, [agentId, accountId, send]);
  const usage = agentId ? props.usage[usageKey(agentId, accountId)] : undefined;

  return (
    <div className="agents">
      {props.agents.map((candidate) => (
        <button
          key={candidate.id}
          type="button"
          className={candidate.id === agentId ? 'selected' : ''}
          onClick={() => {
            props.onAgent(candidate.id);
          }}
        >
          {candidate.name}
          {candidate.id === agentId && props.settings.speed !== undefined && (
            <SpeedMark name={speedName(props.options, candidate.id, props.settings.speed)} />
          )}
        </button>
      ))}
      {props.agents.length === 0 && <p className="error">No agent is installed on this computer.</p>}
      {props.onAccount && saved.length > 0 && (
        <select
          aria-label="Account"
          title="The account this agent uses for new conversations in this project."
          value={accountId ?? ''}
          onChange={(event) => {
            props.onAccount?.(event.target.value || undefined);
          }}
        >
          <option value="">Account: terminal sign-in</option>
          {saved.map((account) => (
            <option key={account.id} value={account.id}>
              Account: {account.label}
            </option>
          ))}
        </select>
      )}
      {props.onOnLimit && saved.length > 0 && (
        <select
          aria-label="At a usage limit"
          title="What conversations of this project do when their account runs out of usage."
          value={props.onLimit ?? 'move'}
          onChange={(event) => {
            props.onOnLimit?.(event.target.value === 'wait' ? 'wait' : 'move');
          }}
        >
          <option value="move">At a limit: move to another account</option>
          <option value="wait">At a limit: wait for the reset</option>
        </select>
      )}
      {(mayApprove(access) ? SETTING_FIELDS : FIELDS_WITHOUT_MODE).map((field) => {
        const choices: Array<Choice> = offered?.[field.list] ?? [];
        return choices.length === 0 ? null : (
          <select
            key={field.key}
            aria-label={field.label}
            title={field.hint}
            value={props.settings[field.key] ?? ''}
            onChange={(event) => {
              const changed = { ...props.settings, [field.key]: event.target.value || undefined };
              // A speed the newly chosen model lacks goes back to Standard.
              if (field.key === 'model' && !speedsOf(offered, changed.model).some((speed) => speed.id === changed.speed)) {
                changed.speed = undefined;
              }
              props.onSettings(changed);
            }}
          >
            <option value="">{field.label}: default</option>
            {choices.map((choice) => (
              <option key={choice.id} value={choice.id} title={choice.description}>
                {field.label}: {choice.name}
              </option>
            ))}
          </select>
        );
      })}
      {speeds.length > 0 && (
        <select
          aria-label="Speed"
          title={speeds.map((speed) => `${speed.name}: ${speed.description}`).join('\n')}
          value={props.settings.speed ?? ''}
          onChange={(event) => {
            props.onSettings({ ...props.settings, speed: event.target.value || undefined });
          }}
        >
          <option value="">Speed: Standard</option>
          {speeds.map((speed) => (
            <option key={speed.id} value={speed.id} title={speed.description}>
              Speed: {speed.name}
            </option>
          ))}
        </select>
      )}
      <div className="presets">
        {props.presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={preset.agent === agentId && sameSettings(preset.settings, props.settings) ? 'selected' : ''}
            title={describePreset(preset, props.agents)}
            onClick={() => {
              props.onPreset(preset);
            }}
          >
            {preset.name}
            {preset.settings.speed !== undefined && (
              <SpeedMark name={speedName(props.options, preset.agent, preset.settings.speed)} />
            )}
          </button>
        ))}
        {agentId !== undefined && presetName === undefined && (
          <button
            type="button"
            onClick={() => {
              setPresetName('');
            }}
          >
            Save as preset
          </button>
        )}
        {agentId !== undefined && presetName !== undefined && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              send({ type: 'preset.save', name: presetName.trim(), agent: agentId, settings: props.settings });
              setPresetName(undefined);
            }}
          >
            <input
              aria-label="Preset name"
              placeholder="Preset name"
              maxLength={MAX_PRESET_NAME}
              value={presetName}
              onChange={(event) => {
                setPresetName(event.target.value);
              }}
            />
            <button type="submit" disabled={presetName.trim() === ''}>
              Save
            </button>
            <button
              type="button"
              onClick={() => {
                setPresetName(undefined);
              }}
            >
              Cancel
            </button>
          </form>
        )}
      </div>
      {usage && (
        <div className="usage">
          <span className="badge">{[usage.account, usage.plan].filter((part) => part !== '').join(' · ')}</span>
          {usage.limits.map((limit) => (
            <span
              key={limit.name}
              className={limit.usedPercent >= NEARLY_OUT_PERCENT ? 'badge failed' : 'badge'}
            >
              {limit.name}: {FULL_PERCENT - limit.usedPercent}% left
              {limit.resetsAt === undefined ? '' : ` · resets ${new Date(limit.resetsAt).toLocaleString()}`}
            </span>
          ))}
          {usage.note !== '' && <span className="badge">{usage.note}</span>}
        </div>
      )}
    </div>
  );
}

function Projects(props: {
  projects: Array<Project>;
  selectedId: string | undefined;
  connected: boolean;
  home: string | undefined;
  suggestions: { path: string; folders: Array<string>; exists: boolean; canCreate: boolean } | undefined;
  onSelect: (id: string) => void;
  send: Send;
}) {
  const [path, setPath] = useState('');
  // The typed folder does not exist yet but can be made.
  const creating = props.suggestions?.path === path && props.suggestions.canCreate;
  function typePath(next: string) {
    setPath(next);
    props.send({ type: 'folders.suggest', path: next });
  }

  function addProject(event: FormEvent) {
    event.preventDefault();
    if (path.trim() === '') {
      return;
    }
    props.send({ type: 'projects.add', path, create: creating });
    setPath('');
  }

  return (
    <section>
      <h2>Projects</h2>
      {props.projects.length === 0 && <p className="empty">No projects yet. Add a folder below.</p>}
      <ul>
        {props.projects.map((project) => (
          <li key={project.id} className={project.id === props.selectedId ? 'selected' : ''}>
            <button
              type="button"
              className="row"
              title={project.path}
              onClick={() => {
                props.onSelect(project.id);
              }}
            >
              <strong>{project.name}</strong>
              <code>{project.path}</code>
            </button>
            <button
              type="button"
              className="quiet"
              aria-label={`Remove ${project.name}`}
              onClick={() => {
                props.send({ type: 'projects.remove', projectId: project.id });
              }}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <form onSubmit={addProject}>
        <input
          aria-label="Folder path"
          placeholder={props.home === undefined ? 'Full path of a folder' : `${props.home}/code/my-project`}
          list="folder-suggestions"
          value={path}
          onFocus={() => {
            // Start from the home folder, the usual place for projects.
            if (path === '' && props.home !== undefined) {
              typePath(`${props.home}/`);
            }
          }}
          onMouseUp={(event) => {
            // The click that filled in the home folder would leave the cursor
            // where it landed, inside the text; typing goes after it instead.
            const input = event.currentTarget;
            if (props.home !== undefined && input.value === `${props.home}/` && input.selectionStart === input.selectionEnd) {
              input.setSelectionRange(input.value.length, input.value.length);
            }
          }}
          onChange={(event) => {
            typePath(event.target.value);
          }}
        />
        <datalist id="folder-suggestions">
          {props.suggestions?.path === path &&
            props.suggestions.folders.map((folder) => <option key={folder} value={`${folder}/`} />)}
        </datalist>
        <button
          type="submit"
          disabled={!props.connected}
          title={creating ? 'Makes this new folder, then adds it as a project.' : undefined}
        >
          {creating ? 'Create and add' : 'Add'}
        </button>
      </form>
    </section>
  );
}

function LabelChip(props: { label: Label }) {
  return <span className={`label ${props.label.color}`}>{props.label.text}</span>;
}

function ConversationRow(props: {
  conversation: Conversation;
  selected: boolean;
  detail: string;
  onOpen: (conversation: Conversation) => void;
  // While several are being picked: whether this one is, and how to flip it.
  checked?: boolean;
  onCheck?: () => void;
  // One line: the title and a dot for the status.
  compact?: boolean;
}) {
  const { conversation, onCheck } = props;
  return (
    <li className={props.selected ? 'selected' : ''}>
      <button
        type="button"
        className={[
          'row',
          props.compact === true ? 'compact' : '',
          props.checked === undefined ? '' : 'picking',
          props.checked === true ? 'checked' : '',
        ]
          .filter((name) => name !== '')
          .join(' ')}
        aria-pressed={props.checked}
        onClick={() => {
          if (onCheck) {
            onCheck();
          } else {
            props.onOpen(conversation);
          }
        }}
        onKeyDown={(event) => {
          // Up and down open the conversation above or below, Inbox groups included.
          const by = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
          if (by === 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
          }
          const rows = Array.from(event.currentTarget.closest('section')?.querySelectorAll<HTMLButtonElement>('button.row') ?? []);
          const next = rows[rows.indexOf(event.currentTarget) + by];
          if (next !== undefined) {
            event.preventDefault();
            next.focus();
            next.click();
          }
        }}
      >
        {props.compact === true && (
          <span className={`dot ${conversation.status}`} title={statusLabel(conversation)} aria-label={statusLabel(conversation)} />
        )}
        <strong className={conversation.unread ? 'unread' : ''}>{conversation.title}</strong>
        {conversation.label && <LabelChip label={conversation.label} />}
        {props.compact !== true && <span className={`badge ${conversation.status}`}>
          {[
            props.detail,
            conversation.worktree === undefined ? '' : `in ${conversation.worktree}`,
            conversation.parent ? `from ${conversation.parent.title}` : '',
            conversation.pinned ? 'Pinned' : '',
            statusLabel(conversation),
            conversation.queue.length > 0 ? `${conversation.queue.length} queued` : '',
          ]
            .filter((part) => part !== '')
            .join(' · ')}
        </span>}
      </button>
    </li>
  );
}

function Inbox(props: {
  projects: Array<Project>;
  conversations: Array<Conversation>;
  openId: string | undefined;
  onOpen: (conversation: Conversation) => void;
}) {
  const open = props.conversations.filter((conversation) => !conversation.completed);
  // Each conversation is listed once, under the first group it fits.
  const groups = INBOX_GROUPS.flatMap((group, index) => {
    const items = open.filter(
      (conversation) =>
        group.matches(conversation) &&
        !INBOX_GROUPS.slice(0, index).some((earlier) => earlier.matches(conversation)),
    );
    return items.length > 0 ? [{ label: group.label, items }] : [];
  });

  return (
    <section>
      {groups.length === 0 && <p className="empty">Nothing is waiting for you.</p>}
      {groups.map((group) => (
        <div key={group.label}>
          <h2>
            {group.label} ({group.items.length})
          </h2>
          <ul>
            {group.items.map((conversation) => (
              <ConversationRow
                key={conversation.id}
                conversation={conversation}
                selected={conversation.id === props.openId}
                detail={
                  props.projects.find((project) => project.id === conversation.projectId)?.name ?? ''
                }
                onOpen={props.onOpen}
              />
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

// How a project's list looks and in what order, saved on this device.
const LIST_VIEW_KEY = 'endjoy.listView';
const SORTS = [
  { id: 'activity', label: 'Latest activity' },
  { id: 'created', label: 'Newest first' },
  { id: 'title', label: 'Title' },
] as const;
type SortId = (typeof SORTS)[number]['id'];
const ListViewSchema = z.object({
  compact: z.boolean().default(false),
  sort: z.enum(['activity', 'created', 'title']).default('activity'),
});
function readListView(): z.infer<typeof ListViewSchema> {
  try {
    return ListViewSchema.parse(JSON.parse(localStorage.getItem(LIST_VIEW_KEY) ?? '{}'));
  } catch {
    return { compact: false, sort: 'activity' };
  }
}

function sortConversations(list: Array<Conversation>, sort: SortId): Array<Conversation> {
  if (sort === 'created') {
    return list.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  if (sort === 'title') {
    return list.toSorted((a, b) => a.title.localeCompare(b.title));
  }
  return list.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// What can be done to several conversations at once.
const BULK_ACTIONS: Array<{ label: string; changes: { completed?: boolean; pinned?: boolean; unread?: boolean } }> = [
  { label: 'Complete', changes: { completed: true } },
  { label: 'Reopen', changes: { completed: false } },
  { label: 'Pin', changes: { pinned: true } },
  { label: 'Unpin', changes: { pinned: false } },
  { label: 'Mark read', changes: { unread: false } },
  { label: 'Mark unread', changes: { unread: true } },
];

function ConversationList(props: {
  now: number;
  conversations: Array<Conversation>;
  openId: string | undefined;
  onNew: () => void;
  onOpen: (conversation: Conversation) => void;
  send: Send;
}) {
  const [filterId, setFilterId] = useState<Filter>('active');
  const [query, setQuery] = useState('');
  // The conversations picked to act on together, or undefined when not picking.
  const [picked, setPicked] = useState<ReadonlySet<string> | undefined>();
  // Asking to confirm deleting the picked conversations.
  const [deleting, setDeleting] = useState(false);
  const access = useContext(AccessContext);
  const [view, setView] = useState(readListView);
  function changeView(next: typeof view) {
    localStorage.setItem(LIST_VIEW_KEY, JSON.stringify(next));
    setView(next);
  }
  const filter = FILTERS.find((candidate) => candidate.id === filterId) ?? FILTERS[0];
  // Every word typed must appear in the title or the label, in any order.
  const words = query.toLowerCase().split(/\s+/u).filter((word) => word !== '');
  const matching = props.conversations.filter(
    (conversation) =>
      filter?.matches(conversation, props.now) &&
      words.every((word) => `${conversation.title} ${conversation.label?.text ?? ''}`.toLowerCase().includes(word)),
  );
  const shown = sortConversations(matching, view.sort);

  return (
    <section>
      <h2>Conversations</h2>
      <div className="toolbar">
        <button type="button" onClick={props.onNew}>
          New conversation
        </button>
        <select
          aria-label="Show conversations"
          value={filterId}
          onChange={(event) => {
            const chosen = FILTERS.find((candidate) => candidate.id === event.target.value);
            if (chosen) {
              setFilterId(chosen.id);
            }
          }}
        >
          {FILTERS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label} (
              {props.conversations.filter((conversation) => option.matches(conversation, props.now)).length})
            </option>
          ))}
        </select>
      </div>
      <input
        type="search"
        className="listSearch"
        aria-label="Search conversations"
        placeholder="Search conversations"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setQuery('');
          } else if (event.key === 'ArrowDown') {
            // Down from the search goes to the first result.
            event.preventDefault();
            event.currentTarget.closest('section')?.querySelector<HTMLButtonElement>('button.row')?.focus();
          }
        }}
      />
      <div className="toolbar listView">
        <select
          aria-label="Sort conversations"
          value={view.sort}
          onChange={(event) => {
            const sort = SORTS.find((each) => each.id === event.target.value);
            if (sort) {
              changeView({ ...view, sort: sort.id });
            }
          }}
        >
          {SORTS.map((sort) => (
            <option key={sort.id} value={sort.id}>
              {sort.label}
            </option>
          ))}
        </select>
        <label>
          <input
            type="checkbox"
            checked={view.compact}
            onChange={(event) => {
              changeView({ ...view, compact: event.target.checked });
            }}
          />{' '}
          Compact
        </label>
      </div>
      {access !== 'view' && shown.length > 0 && picked === undefined && (
        <button
          type="button"
          className="quiet"
          onClick={() => {
            setPicked(new Set());
          }}
        >
          Select
        </button>
      )}
      {picked !== undefined && (
        <div className="bulkBar">
          <span>{`${picked.size} selected`}</span>
          <button
            type="button"
            onClick={() => {
              setPicked(new Set(shown.map((conversation) => conversation.id)));
            }}
          >
            All shown
          </button>
          {BULK_ACTIONS.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={picked.size === 0}
              onClick={() => {
                for (const conversation of props.conversations) {
                  if (picked.has(conversation.id)) {
                    props.send({
                      type: 'conversation.update',
                      projectId: conversation.projectId,
                      conversationId: conversation.id,
                      ...action.changes,
                    });
                  }
                }
                setPicked(undefined);
              }}
            >
              {action.label}
            </button>
          ))}
          {deleting ? (
            <>
              <span>{`Delete ${picked.size} for good?`}</span>
              <button
                type="button"
                className="danger"
                onClick={() => {
                  for (const conversation of props.conversations) {
                    if (picked.has(conversation.id)) {
                      localStorage.removeItem(`${DRAFT_PREFIX}${conversation.id}`);
                      props.send({ type: 'conversation.delete', projectId: conversation.projectId, conversationId: conversation.id });
                    }
                  }
                  setDeleting(false);
                  setPicked(undefined);
                }}
              >
                Delete
              </button>
            </>
          ) : (
            access !== 'view' && (
              <button
                type="button"
                disabled={picked.size === 0}
                onClick={() => {
                  setDeleting(true);
                }}
              >
                Delete
              </button>
            )
          )}
          <button
            type="button"
            onClick={() => {
              setDeleting(false);
              setPicked(undefined);
            }}
          >
            Cancel
          </button>
        </div>
      )}
      {shown.length === 0 && <p className="empty">{words.length > 0 ? 'No conversation here matches.' : 'Nothing here.'}</p>}
      <ul>
        {shown.map((conversation) => (
          <ConversationRow
            key={conversation.id}
            conversation={conversation}
            selected={conversation.id === props.openId}
            detail=""
            onOpen={props.onOpen}
            checked={picked?.has(conversation.id)}
            compact={view.compact}
            onCheck={
              picked === undefined
                ? undefined
                : () => {
                    const next = new Set(picked);
                    if (!next.delete(conversation.id)) {
                      next.add(conversation.id);
                    }
                    setPicked(next);
                  }
            }
          />
        ))}
      </ul>
    </section>
  );
}

// The statuses from which the last message can be sent again, and what the button says.
const RETRY_LABELS: Partial<Record<ConversationStatus, string>> = {
  stopped: 'Retry',
  failed: 'Retry',
  'out-of-usage': 'Resume now',
};

// Statuses in which a conversation's agent is still at it.
const BUSY_STATUSES = new Set<ConversationStatus>(['working', 'needs-input', 'waiting', 'watching']);

const HOUR_MS = 3_600_000;
const SNOOZE_CHOICES = [
  { label: '1 hour', hours: 1 },
  { label: '1 day', hours: 24 },
  { label: '1 week', hours: 168 },
];

function ConversationView({
  open,
  agents,
  options,
  usage,
  accounts,
  projectAccounts,
  others,
  presets,
  projectPath,
  worktrees,
  snoozed,
  skills,
  mentionResults,
  files,
  send,
  onClose,
  notes,
}: {
  open: OpenConversation;
  agents: Array<AgentInfo>;
  options: Partial<Record<AgentId, AgentOptions>>;
  usage: Record<string, AgentUsage>;
  accounts: Array<Account>;
  projectAccounts: Project['accounts'];
  // The project's other conversations, to hold a message until one finishes.
  others: Array<Conversation>;
  presets: Array<Preset>;
  // Paths under it are shown relative to it.
  projectPath: string;
  // The project's worktrees, or undefined when its folder is not a git repository.
  worktrees: Array<string> | undefined;
  snoozed: boolean;
  skills: Record<string, Array<Choice>>;
  mentionResults: ComposerPickers['results'];
  files: ComposerFiles;
  send: Send;
  // Closes the conversation, back to the list.
  onClose: () => void;
  // This conversation's sticky notes.
  notes: Array<Note>;
}) {
  // The agent for the next message. It becomes the conversation's agent on send.
  const [nextAgent, setNextAgent] = useState(open.conversation.agent);
  // Settings start from what each agent last used in this conversation.
  const [nextSettings, setNextSettings] = useState(open.conversation.settings);
  // The worktree name being typed to move this conversation, or undefined while closed.
  const [moving, setMoving] = useState<string | undefined>(undefined);
  // What Retry with would change, when the picker above the message box differs
  // from what the conversation last used.
  const pickedSettings = nextSettings[nextAgent] ?? {};
  const usedSettings = open.conversation.settings[nextAgent] ?? {};
  const changedFields = (['model', 'effort', 'speed', 'mode'] as const).filter(
    (field) => pickedSettings[field] !== undefined && pickedSettings[field] !== usedSettings[field],
  );
  const retryChanges =
    nextAgent !== open.conversation.agent
      ? `${agents.find((agent) => agent.id === nextAgent)?.name ?? nextAgent}${pickedSettings.model === undefined ? '' : ` · ${pickedSettings.model}`}`
      : changedFields.length > 0
        ? changedFields.map((field) => pickedSettings[field]).join(' · ')
        : undefined;
  const access = useContext(AccessContext);
  // Asking to confirm Delete.
  const [deleting, setDeleting] = useState(false);
  // A note being written: on some words of a reply, or on the conversation.
  const [draft, setDraft] = useState<{ eventId?: string; quote?: string } | undefined>();
  // Words selected in a reply, with where to show Add note and Quote in message.
  const [selected, setSelected] = useState<{ eventId: string; quote: string; x: number; y: number } | undefined>();
  // Changed to make the message box read its draft again after text was added to it.
  const [composerKey, setComposerKey] = useState(0);
  function addToReply(text: string) {
    const key = `${DRAFT_PREFIX}${open.conversation.id}`;
    const waiting = localStorage.getItem(key)?.trimEnd() ?? '';
    localStorage.setItem(key, waiting === '' ? `${text}\n\n` : `${waiting}\n\n${text}\n\n`);
    setComposerKey((count) => count + 1);
  }
  function noteCards(eventId: string | undefined) {
    const kept = notes.filter((note) => note.eventId === eventId);
    const writing = draft !== undefined && draft.eventId === eventId;
    if (kept.length === 0 && !writing) {
      return null;
    }
    return (
      <div className="noteStack">
        {writing && (
          <NoteCard
            text=""
            quote={draft.quote}
            isNew
            onSave={(text) => {
              send({
                type: 'note.save',
                projectId: open.conversation.projectId,
                conversationId: open.conversation.id,
                eventId: draft.eventId,
                quote: draft.quote,
                text,
              });
              setDraft(undefined);
            }}
            onDiscard={() => {
              setDraft(undefined);
            }}
          />
        )}
        {kept.map((note) => (
          <NoteCard
            key={`${note.id}:${note.updatedAt}`}
            noteId={note.id}
            text={note.text}
            quote={note.quote}
            isNew={false}
            onSave={(text) => {
              send({ type: 'note.save', projectId: open.conversation.projectId, id: note.id, text });
            }}
            onDiscard={() => {}}
            onRemove={
              access === 'view'
                ? undefined
                : () => {
                    send({ type: 'note.remove', projectId: open.conversation.projectId, id: note.id });
                  }
            }
            onAddToReply={
              access === 'view'
                ? undefined
                : () => {
                    addToReply(noteForReply(note));
                  }
            }
          />
        ))}
      </div>
    );
  }
  // The label being written, while its form is open.
  const [labeling, setLabeling] = useState<Label | undefined>();
  // The title being typed while renaming.
  const [naming, setNaming] = useState<string | undefined>();
  // The note for Compact being typed, or undefined while closed.
  const [compactNote, setCompactNote] = useState<string | undefined>(undefined);
  // The conversation the next message waits for, or '' to send it as usual.
  const [after, setAfter] = useState('');
  const busyOthers = others.filter((other) => BUSY_STATUSES.has(other.status));
  // A conversation that finished meanwhile is no longer a choice.
  const waitFor = busyOthers.some((other) => other.id === after) ? after : '';
  const nameOf = (id: AgentId | undefined) => agents.find((agent) => agent.id === id)?.name ?? '';
  const severalAgents = Object.keys(open.conversation.sessions).length > 1;
  const { conversation, events, streaming } = open;

  function compact(note: string) {
    // An empty note means no note: the daemon sends a bare /compact.
    send({
      type: 'conversation.compact',
      projectId: conversation.projectId,
      conversationId: conversation.id,
      note: note.trim(),
    });
    setCompactNote(undefined);
  }
  // The account the next message runs on, as the daemon picks it: the session's own,
  // unless that account was removed, else the project's choice for a new session.
  const session = conversation.sessions[nextAgent];
  const sessionAccountKept =
    session !== undefined &&
    (session.account === undefined || accounts.some((account) => account.id === session.account));
  const nextAccount = sessionAccountKept ? session.account : projectAccounts[nextAgent];
  const busy =
    conversation.status === 'working' || conversation.status === 'needs-input' || conversation.status === 'waiting';
  const endRef = useRef<HTMLDivElement>(null);
  const eventsRef = useRef<HTMLDivElement>(null);
  // Where each note's quoted words are in the replies, to go to the note on a click.
  const highlighted = useRef(new Map<string, Range>());
  useEffect(() => {
    if (eventsRef.current !== null) {
      highlighted.current = highlightNotes(eventsRef.current, notes);
    }
    return () => {
      CSS.highlights.delete(NOTE_HIGHLIGHT);
    };
  }, [notes, events]);
  const paused =
    conversation.queue.length > 0 &&
    (conversation.status === 'stopped' || conversation.status === 'failed');

  // A conversation on screen is being read.
  useEffect(() => {
    if (conversation.unread) {
      send({
        type: 'conversation.update',
        projectId: conversation.projectId,
        conversationId: conversation.id,
        unread: false,
      });
    }
  }, [conversation.unread, conversation.projectId, conversation.id, send]);

  function sendMessage(text: string, sendNow: boolean, mentions: Array<Mention> = []) {
    send({
      type: 'conversation.send',
      projectId: conversation.projectId,
      conversationId: conversation.id,
      text,
      agent: nextAgent,
      settings: nextSettings[nextAgent],
      now: sendNow,
      attachments: files.attachments,
      mentions,
      after: waitFor === '' ? undefined : waitFor,
    });
    files.drop();
    setAfter('');
  }

  function update(changes: {
    completed?: boolean;
    pinned?: boolean;
    unread?: boolean;
    title?: string;
    label?: Label | null;
    snoozedUntil?: string | null;
  }) {
    send({
      type: 'conversation.update',
      projectId: conversation.projectId,
      conversationId: conversation.id,
      ...changes,
    });
  }

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [events.length, streaming]);

  return (
    <section className="conversation">
      <header>
        {naming === undefined ? (
          <h2>{conversation.title}</h2>
        ) : (
          <form
            className="rename"
            onSubmit={(event) => {
              event.preventDefault();
              if (naming.trim() !== '' && naming.trim() !== conversation.title) {
                update({ title: naming.trim() });
              }
              setNaming(undefined);
            }}
          >
            <input
              aria-label="Conversation title"
              maxLength={100}
              value={naming}
              autoFocus
              onChange={(event) => {
                setNaming(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setNaming(undefined);
                }
              }}
            />
            <button type="submit" disabled={naming.trim() === ''}>
              Save
            </button>
          </form>
        )}
        {conversation.label && naming === undefined && <LabelChip label={conversation.label} />}
        <span className="badge">
          {nameOf(conversation.agent)}
          {conversation.worktree === undefined ? '' : ` · worktree ${conversation.worktree}`}
        </span>
        {conversation.status === 'waiting' && (
          <button
            type="button"
            title="Start this conversation now, past the limit of agents at once set in Settings."
            onClick={() => {
              send({ type: 'conversation.startNow', projectId: conversation.projectId, conversationId: conversation.id });
            }}
          >
            Start now
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            update({ pinned: !conversation.pinned });
          }}
        >
          {conversation.pinned ? 'Unpin' : 'Pin'}
        </button>
        {naming === undefined && (
          <button
            type="button"
            onClick={() => {
              setNaming(conversation.title.slice(0, 100));
            }}
          >
            Rename
          </button>
        )}
        {access !== 'view' && (
          <button
            type="button"
            title="A note on the whole conversation, shown at its top and in Notes."
            onClick={() => {
              setDraft({});
            }}
          >
            Note
          </button>
        )}
        {labeling === undefined ? (
          <button
            type="button"
            onClick={() => {
              setLabeling(conversation.label ?? { text: '', color: 'blue' });
            }}
          >
            Label
          </button>
        ) : (
          <form
            className="rename"
            onSubmit={(event) => {
              event.preventDefault();
              if (labeling.text.trim() !== '') {
                update({ label: { text: labeling.text.trim(), color: labeling.color } });
              }
              setLabeling(undefined);
            }}
          >
            <input
              aria-label="Label"
              placeholder="Label"
              maxLength={80}
              value={labeling.text}
              autoFocus
              onChange={(event) => {
                setLabeling({ ...labeling, text: event.target.value });
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setLabeling(undefined);
                }
              }}
            />
            <select
              aria-label="Label color"
              value={labeling.color}
              onChange={(event) => {
                const color = LABEL_COLORS.find((each) => each === event.target.value);
                if (color !== undefined) {
                  setLabeling({ ...labeling, color });
                }
              }}
            >
              {LABEL_COLORS.map((color) => (
                <option key={color} value={color}>
                  {`${color.slice(0, 1).toUpperCase()}${color.slice(1)}`}
                </option>
              ))}
            </select>
            <button type="submit" disabled={labeling.text.trim() === ''}>
              Save
            </button>
            {conversation.label && (
              <button
                type="button"
                onClick={() => {
                  update({ label: null });
                  setLabeling(undefined);
                }}
              >
                Remove
              </button>
            )}
          </form>
        )}
        <button
          type="button"
          title="Closes the conversation and keeps it marked as unread in the list and the Inbox."
          onClick={() => {
            update({ unread: true });
            onClose();
          }}
        >
          Mark unread
        </button>
        {access !== 'view' &&
          (deleting ? (
            <span className="confirmDelete">
              Delete for good?
              <button
                type="button"
                className="danger"
                onClick={() => {
                  localStorage.removeItem(`${DRAFT_PREFIX}${conversation.id}`);
                  send({ type: 'conversation.delete', projectId: conversation.projectId, conversationId: conversation.id });
                  onClose();
                }}
              >
                Delete
              </button>
              <button
                type="button"
                onClick={() => {
                  setDeleting(false);
                }}
              >
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              title="Deletes the conversation, its files and its notes. Changes the agent made to the project stay."
              onClick={() => {
                setDeleting(true);
              }}
            >
              Delete
            </button>
          ))}
        {snoozed ? (
          <button
            type="button"
            onClick={() => {
              update({ snoozedUntil: null });
            }}
          >
            Unsnooze
          </button>
        ) : (
          <select
            aria-label="Snooze"
            value=""
            onChange={(event) => {
              const hours = Number(event.target.value);
              update({ snoozedUntil: new Date(Date.now() + hours * HOUR_MS).toISOString() });
            }}
          >
            <option value="" disabled>
              Snooze
            </option>
            {SNOOZE_CHOICES.map((choice) => (
              <option key={choice.hours} value={choice.hours}>
                {choice.label}
              </option>
            ))}
          </select>
        )}
        {!busy && conversation.queue.length === 0 && conversation.worktree === undefined && worktrees !== undefined && (
          moving === undefined ? (
            <button
              type="button"
              title="Move this conversation into a worktree: a separate copy of the project on its own branch."
              onClick={() => {
                setMoving('');
              }}
            >
              Worktree
            </button>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (moving.trim() !== '') {
                  send({
                    type: 'conversation.worktree',
                    projectId: conversation.projectId,
                    conversationId: conversation.id,
                    name: moving.trim(),
                  });
                  setMoving(undefined);
                }
              }}
            >
              <input
                aria-label="Worktree name"
                list="move-worktrees"
                placeholder="Worktree name"
                value={moving}
                onChange={(event) => {
                  setMoving(event.target.value);
                }}
              />
              <datalist id="move-worktrees">
                {worktrees.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <button type="submit">Move</button>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setMoving(undefined);
                }}
              >
                Cancel
              </button>
            </form>
          )
        )}
        {!busy &&
          conversation.queue.length === 0 &&
          (conversation.agent === 'claude' || conversation.agent === 'codex') &&
          conversation.sessions[conversation.agent] !== undefined &&
          (compactNote === undefined ? (
            <button
              type="button"
              title="Shrink what the agent remembers of this conversation to a summary, so long conversations cost less and leave room. The messages here stay."
              onClick={() => {
                // Claude Code takes a note on what the summary must keep; Codex does not.
                if (conversation.agent === 'claude') {
                  setCompactNote('');
                } else {
                  compact('');
                }
              }}
            >
              Compact
            </button>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                compact(compactNote);
              }}
            >
              <input
                aria-label="What the summary must keep"
                placeholder="Keep, for example: the API decisions (optional)"
                maxLength={2000}
                value={compactNote}
                onChange={(event) => {
                  setCompactNote(event.target.value);
                }}
              />
              <button type="submit">Compact</button>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setCompactNote(undefined);
                }}
              >
                Cancel
              </button>
            </form>
          ))}
        <button
          type="button"
          onClick={() => {
            send({
              type: 'conversation.fork',
              projectId: conversation.projectId,
              conversationId: conversation.id,
            });
          }}
        >
          Fork
        </button>
        {!busy && conversation.status !== 'watching' && (
          <button
            type="button"
            onClick={() => {
              update({ completed: !conversation.completed });
            }}
          >
            {conversation.completed ? 'Reopen' : 'Complete'}
          </button>
        )}
        {RETRY_LABELS[conversation.status] !== undefined && (
          <button
            type="button"
            onClick={() => {
              send({
                type: 'conversation.retry',
                projectId: conversation.projectId,
                conversationId: conversation.id,
              });
            }}
          >
            {RETRY_LABELS[conversation.status]}
          </button>
        )}
        {RETRY_LABELS[conversation.status] !== undefined && retryChanges !== undefined && (
          <button
            type="button"
            title="Sends the last message again with the agent and settings chosen above the message box."
            onClick={() => {
              send({
                type: 'conversation.retry',
                projectId: conversation.projectId,
                conversationId: conversation.id,
                agent: nextAgent,
                settings: nextSettings[nextAgent],
              });
            }}
          >
            {`Retry with ${retryChanges}`}
          </button>
        )}
        {(busy || conversation.status === 'watching') && (
          <button
            type="button"
            onClick={() => {
              send({ type: 'conversation.stop', conversationId: conversation.id });
            }}
          >
            Stop
          </button>
        )}
      </header>
      <div
        ref={eventsRef}
        className="events"
        onClick={(event) => {
          // Selecting highlighted words goes to their note.
          if (window.getSelection()?.toString() !== '') {
            return;
          }
          const id = noteAt(highlighted.current, event.clientX, event.clientY);
          const card = id === undefined ? null : event.currentTarget.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(id)}"]`);
          card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          card?.querySelector('textarea')?.focus();
        }}
        onMouseUp={() => {
          // Words selected inside one reply offer Add note and Quote in message.
          const chosen = window.getSelection();
          const quote = chosen?.toString().trim() ?? '';
          const element = chosen?.anchorNode?.parentElement?.closest<HTMLElement>('[data-event-id]');
          const other = chosen?.focusNode?.parentElement?.closest<HTMLElement>('[data-event-id]');
          const eventId = element?.dataset['eventId'];
          if (chosen === null || chosen === undefined || quote === '' || eventId === undefined || element !== other) {
            setSelected(undefined);
            return;
          }
          const box = chosen.getRangeAt(0).getBoundingClientRect();
          setSelected({ eventId, quote: quote.slice(0, 5000), x: box.left + box.width / 2, y: box.top });
        }}
      >
        {noteCards(undefined)}
        {events.map((event) => (
          <EventRow
            key={event.id}
            event={event}
            agentName={severalAgents && event.kind === 'assistant' ? nameOf(event.agent) : ''}
            projectPath={projectPath}
            send={send}
            notes={noteCards(event.id)}
          />
        ))}
        {!busy && conversation.suggestions.length > 0 && (
          <div className="suggestions">
            <span className="badge">Possible next steps</span>
            {conversation.suggestions.map((step) => (
              <button
                key={step}
                type="button"
                onClick={() => {
                  sendMessage(step, false);
                }}
              >
                {step}
              </button>
            ))}
          </div>
        )}
        {conversation.forkedFrom && conversation.forkSession && (
          <p className="empty">
            Forked from {conversation.forkedFrom.title}. Nothing runs until you send a message.
          </p>
        )}
        {streaming !== '' && (
          <div className="assistant">
            <Reply text={streaming} />
          </div>
        )}
        {statusLabel(conversation) !== '' && (
          <p className={`badge ${conversation.status}`}>{statusLabel(conversation)}</p>
        )}
        <div ref={endRef} />
      </div>
      {conversation.queue.length > 0 && (
        <div className="queue">
          <h2>{paused ? 'Queue paused. Send a message to continue.' : 'Queued'}</h2>
          <ol>
            {conversation.queue.map((queued, index) => (
              <QueuedMessage
                key={queued.id}
                conversation={conversation}
                queued={queued}
                first={index === 0}
                send={send}
              />
            ))}
          </ol>
        </div>
      )}
      <AgentBar
        agents={agents.filter((agent) => agent.installed)}
        options={options}
        usage={usage}
        agentId={nextAgent}
        accounts={accounts}
        accountId={nextAccount}
        settings={nextSettings[nextAgent] ?? {}}
        onAgent={setNextAgent}
        onSettings={(settings) => {
          setNextSettings((previous) => ({ ...previous, [nextAgent]: settings }));
        }}
        presets={presets}
        onPreset={(preset) => {
          setNextAgent(preset.agent);
          setNextSettings((previous) => ({ ...previous, [preset.agent]: preset.settings }));
        }}
        send={send}
      />
      {busyOthers.length > 0 && (
        <label className="hint when">
          Send{' '}
          <select
            aria-label="When to send"
            value={waitFor}
            onChange={(event) => {
              setAfter(event.target.value);
            }}
          >
            <option value="">as usual</option>
            {busyOthers.map((other) => (
              <option key={other.id} value={other.id}>
                after {other.title} finishes
              </option>
            ))}
          </select>
        </label>
      )}
      {selected !== undefined && (
        <div className="selectionBar" style={{ left: selected.x, top: selected.y }} onMouseDown={(event) => { event.preventDefault(); }}>
          {access !== 'view' && (
            <button
              type="button"
              onClick={() => {
                setDraft({ eventId: selected.eventId, quote: selected.quote });
                setSelected(undefined);
                window.getSelection()?.removeAllRanges();
              }}
            >
              Add note
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              addToReply(noteForReply({ quote: selected.quote, text: '' }).trimEnd());
              setSelected(undefined);
              window.getSelection()?.removeAllRanges();
            }}
          >
            Quote in message
          </button>
        </div>
      )}
      <Composer
        key={composerKey}
        placeholder={busy ? 'Queue a follow-up for when the agent finishes' : `Reply to ${nameOf(nextAgent)}`}
        label={busy ? 'Queue' : 'Send'}
        disabled={false}
        draftKey={conversation.id}
        files={files}
        pickers={{
          agent: nextAgent,
          skills: skills[skillsKey(conversation.projectId, nextAgent)],
          results: mentionResults,
        }}
        onSend={(text, mentions) => {
          sendMessage(text, false, mentions);
        }}
        onSendNow={
          busy
            ? (text, mentions) => {
                sendMessage(text, true, mentions);
              }
            : undefined
        }
      />
    </section>
  );
}

// A follow-up waiting for its turn. It can be edited, moved earlier or removed until it is sent.
function QueuedMessage({
  conversation,
  queued,
  first,
  send,
}: {
  conversation: Conversation;
  queued: Conversation['queue'][number];
  first: boolean;
  send: Send;
}) {
  const [draft, setDraft] = useState<string | undefined>();
  const target = { projectId: conversation.projectId, conversationId: conversation.id, queuedId: queued.id };

  if (draft !== undefined) {
    return (
      <li>
        <textarea
          aria-label="Edit queued message"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
        />
        <button
          type="button"
          disabled={draft.trim() === ''}
          onClick={() => {
            send({ type: 'queue.edit', ...target, text: draft });
            setDraft(undefined);
          }}
        >
          Save
        </button>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            setDraft(undefined);
          }}
        >
          Cancel
        </button>
      </li>
    );
  }
  return (
    <li>
      <span>
        {queued.text}
        {queued.after && <span className="hint"> · after {queued.after.title} finishes</span>}
      </span>
      <button
        type="button"
        className="quiet"
        onClick={() => {
          setDraft(queued.text);
        }}
      >
        Edit
      </button>
      {!first && (
        <button
          type="button"
          className="quiet"
          aria-label="Move queued message up"
          onClick={() => {
            send({ type: 'queue.edit', ...target, moveUp: true });
          }}
        >
          Up
        </button>
      )}
      <button
        type="button"
        className="quiet"
        aria-label="Remove queued message"
        onClick={() => {
          send({ type: 'queue.remove', ...target });
        }}
      >
        Remove
      </button>
    </li>
  );
}

function EventRow({
  event,
  agentName,
  projectPath,
  send,
  notes,
}: {
  event: ConversationEvent;
  agentName: string;
  projectPath: string;
  send: Send;
  // The sticky notes on this reply.
  notes: ReactNode;
}) {
  const access = useContext(AccessContext);
  switch (event.kind) {
    case 'user':
      return (
        // A div, not a p: a folded paste is a block that a paragraph cannot hold.
        <div className="user">
          <UserText text={event.text} />
          {(event.attachments ?? []).map((attachment) => (
            <span key={attachment.path} className="chip">
              {attachment.name}
            </span>
          ))}
        </div>
      );
    case 'assistant':
      return (
        <div className="assistant" data-event-id={event.id}>
          {notes}
          {agentName !== '' && <span className="badge by">{agentName}</span>}
          <div className="replyText">
            <Reply text={event.text} />
          </div>
        </div>
      );
    case 'note':
      return <p className="note">{event.text}</p>;
    case 'error':
      return <p className="error">{event.message}</p>;
    case 'question':
      return <QuestionCard event={event} send={send} />;
    case 'tool': {
      const input = readableInput(event.input, projectPath);
      return (
        <details className="tool">
          <summary>
            {event.name} <span className={`badge ${event.status}`}>{event.status}</span>
            {input.hint !== '' && <span className="hint"> {input.hint}</span>}
          </summary>
          <pre>{input.body}</pre>
          {event.output !== undefined && event.output !== '' && <pre>{event.output}</pre>}
        </details>
      );
    }
    case 'approval': {
      const input = readableInput(event.input, projectPath);
      return (
        <div className="approval">
          <strong>Allow {event.toolName}?</strong>
          {input.hint !== '' && !input.body.startsWith(input.hint) && <span className="hint"> {input.hint}</span>}
          <pre>{input.body}</pre>
          {event.decision === 'pending' && !mayApprove(access) && (
            <span className="hint">Approve this on the computer endjoy runs on.</span>
          )}
          {event.decision === 'pending' && mayApprove(access) && (
            <div className="actions">
              <button
                type="button"
                onClick={() => {
                  send({ type: 'approval.answer', approvalId: event.id, allow: true });
                }}
              >
                Allow once
              </button>
              <button
                type="button"
                onClick={() => {
                  send({ type: 'approval.answer', approvalId: event.id, allow: false });
                }}
              >
                Deny
              </button>
            </div>
          )}
          {event.decision !== 'pending' && <span className={`badge ${event.decision}`}>{event.decision}</span>}
        </div>
      );
    }
  }
}

// What the message box needs to attach files: where they go and the ones waiting to be sent.
interface ComposerFiles {
  projectId: string;
  attachments: Array<Attachment>;
  send: Send;
  drop: (path?: string) => void;
  // The project's secret names, on the computer endjoy runs on; a pasted token
  // is offered as a secret only there.
  secretNames: Array<string> | undefined;
}

// What the message box needs for its two pickers: `/` for the agent's skills and
// `@` for things of the project.
interface ComposerPickers {
  agent: AgentId | undefined;
  // Undefined until the agent has been asked for its skills in this project.
  skills: Array<Choice> | undefined;
  results: { projectId: string; query: string; items: Array<Mention> } | undefined;
}

const MAX_PICKS = 8;
const DRAFT_PREFIX = 'endjoy.draft.';

// Questions from the agent. Each takes one of the offered options or the user's own words.
function QuestionCard({
  event,
  send,
}: {
  event: Extract<ConversationEvent, { kind: 'question' }>;
  send: Send;
}) {
  const [answers, setAnswers] = useState(() => event.questions.map(() => ''));
  const open = event.answers === undefined && event.dismissed !== true;

  function setAnswer(index: number, value: string) {
    setAnswers((previous) => previous.with(index, value));
  }

  return (
    <div className="approval">
      {event.questions.map((item, index) => (
        <div key={item.question} className="question">
          <strong>{item.question}</strong>
          {open ? (
            <>
              <div className="actions">
                {item.options.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className={answers[index] === option ? 'selected' : ''}
                    onClick={() => {
                      setAnswer(index, option);
                    }}
                  >
                    {option}
                  </button>
                ))}
              </div>
              <input
                aria-label={`Answer to: ${item.question}`}
                placeholder="Or answer in your own words"
                value={answers[index] ?? ''}
                onChange={(change) => {
                  setAnswer(index, change.target.value);
                }}
              />
            </>
          ) : (
            <span className="badge">{event.answers?.[index] ?? 'Set aside'}</span>
          )}
        </div>
      ))}
      {open && (
        <div className="actions">
          <button
            type="button"
            disabled={answers.some((answer) => answer.trim() === '')}
            onClick={() => {
              send({ type: 'question.answer', questionId: event.id, answers });
            }}
          >
            {event.questions.length === 1 ? 'Send answer' : `Send ${event.questions.length} answers`}
          </button>
          <button
            type="button"
            onClick={() => {
              send({ type: 'question.answer', questionId: event.id });
            }}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}

function Composer(props: {
  placeholder: string;
  label: string;
  disabled: boolean;
  // Unsent text is kept under this key on this device and comes back when the box reopens.
  draftKey: string;
  files: ComposerFiles;
  pickers: ComposerPickers;
  onSend: (text: string, mentions: Array<Mention>) => void;
  // Set while the agent works: sends the message to it right away (Ctrl or Cmd + Enter).
  onSendNow?: ((text: string, mentions: Array<Mention>) => void) | undefined;
}) {
  const { draftKey, files } = props;
  const access = useContext(AccessContext);
  const [text, setText] = useState(() => localStorage.getItem(DRAFT_PREFIX + draftKey) ?? '');
  const picker = useRef<HTMLInputElement>(null);
  const { pickers } = props;
  const [mentions, setMentions] = useState<Array<Mention>>([]);
  // Long pastes, kept as cards beside the message and added to it on send.
  const [pastes, setPastes] = useState<Array<string>>([]);
  // A pasted token waiting for Keep as secret or Paste as text.
  const [offer, setOffer] = useState<(FoundSecret & { pasted: string }) | undefined>();
  const taken = offer !== undefined && (files.secretNames?.includes(offer.name) ?? false);
  // The text a picker was closed on with Escape, so it stays closed until the text changes.
  const [dismissed, setDismissed] = useState('');

  // What is being typed for a picker: a skill name after a `/` that starts the
  // message, or a name after an `@` at the end of it.
  const skillQuery = /^\/(\S*)$/.exec(text)?.[1];
  const mentionQuery = /(?:^|\s)@([^\s@]*)$/.exec(text)?.[1];
  const { projectId, send } = files;
  const { agent } = pickers;
  const skillsKnown = pickers.skills !== undefined;

  // Asked once, the first time a `/` opens the skill picker for this agent.
  const pickingSkill = skillQuery !== undefined;
  useEffect(() => {
    if (pickingSkill && agent !== undefined && !skillsKnown) {
      send({ type: 'agent.skills', projectId, agent });
    }
  }, [pickingSkill, agent, skillsKnown, projectId, send]);

  useEffect(() => {
    if (mentionQuery !== undefined) {
      send({ type: 'mention.search', projectId, query: mentionQuery });
    }
  }, [mentionQuery, projectId, send]);

  const found =
    mentionQuery !== undefined && pickers.results?.projectId === projectId && pickers.results.query === mentionQuery
      ? pickers.results.items
      : [];
  const skillPicks =
    skillQuery === undefined
      ? []
      : (pickers.skills ?? [])
          .filter((skill) => skill.id.toLowerCase().includes(skillQuery.toLowerCase()))
          .slice(0, MAX_PICKS);
  const picks: Array<{ key: string; label: string; detail: string; choose: () => void }> =
    dismissed === text
      ? []
      : [
          ...skillPicks.map((skill) => ({
            key: skill.id,
            label: skill.name,
            detail: skill.description,
            choose: () => {
              change(`${skill.name} `);
            },
          })),
          ...found.slice(0, MAX_PICKS).map((item) => ({
            key: `${item.kind}:${item.ref}`,
            label: item.label,
            detail: item.kind,
            choose: () => {
              setMentions((previous) => [...previous, item]);
              change(text.replace(/@[^\s@]*$/, `@${item.label} `));
            },
          })),
        ];

  function change(value: string) {
    setText(value);
    if (value === '') {
      localStorage.removeItem(DRAFT_PREFIX + draftKey);
    } else {
      localStorage.setItem(DRAFT_PREFIX + draftKey, value);
    }
  }

  function attach(list: Iterable<File>) {
    for (const file of list) {
      const reader = new FileReader();
      reader.addEventListener('load', () => {
        // A data URL is "data:<type>;base64,<bytes>"; the daemon wants the bytes.
        const data = typeof reader.result === 'string' ? reader.result.split(',')[1] : undefined;
        if (data !== undefined) {
          files.send({ type: 'attachment.upload', projectId: files.projectId, name: file.name, data });
        }
      });
      reader.readAsDataURL(file);
    }
  }

  function submit(sendNow: boolean) {
    if ((text.trim() === '' && files.attachments.length === 0 && pastes.length === 0) || props.disabled) {
      return;
    }
    // A mention counts only while its name is still in the message.
    const kept = mentions.filter((item) => text.includes(`@${item.label}`));
    const full = [
      text,
      ...pastes.map((paste, index) => `<pasted-text n="${index + 1}">\n${paste}\n</pasted-text>`),
    ]
      .filter((part) => part.trim() !== '')
      .join('\n\n');
    if (sendNow && props.onSendNow) {
      props.onSendNow(full, kept);
    } else {
      props.onSend(full, kept);
    }
    setMentions([]);
    setPastes([]);
    change('');
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const first = picks[0];
    if (first && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault();
      first.choose();
    } else if (first && event.key === 'Escape') {
      setDismissed(text);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit(event.ctrlKey || event.metaKey);
    }
  }

  if (access === 'view') {
    return <p className="composer viewOnly">View only</p>;
  }
  return (
    <div className="composer">
      {offer !== undefined && (
        <div className="secretOffer" role="group" aria-label="Pasted secret">
          <span>{`This looks like ${offer.kind}.`}</span>
          <input
            aria-label="Secret name"
            value={offer.name}
            onChange={(event) => {
              setOffer({ ...offer, name: event.target.value.toUpperCase() });
            }}
          />
          <button
            type="button"
            disabled={!SECRET_NAME.test(offer.name)}
            onClick={() => {
              send({
                type: 'secret.add',
                projectId,
                name: offer.name,
                value: offer.value,
                replace: taken,
              });
              const reference = `\`${offer.name}\` (project secret)`;
              change(text === '' || /\s$/u.test(text) ? `${text}${reference}` : `${text} ${reference}`);
              setOffer(undefined);
            }}
          >
            {taken ? 'Replace the secret' : 'Keep as secret'}
          </button>
          <button
            type="button"
            onClick={() => {
              change(`${text}${offer.pasted}`);
              setOffer(undefined);
            }}
          >
            Paste as text
          </button>
          {taken && <span className="hint">{`This project already has a secret called ${offer.name}.`}</span>}
          {!SECRET_NAME.test(offer.name) && (
            <span className="hint">Use capital letters, digits and underscores.</span>
          )}
        </div>
      )}
      {picks.length > 0 && (
        <ul className="picks">
          {picks.map((pick, index) => (
            <li key={pick.key}>
              <button type="button" className={index === 0 ? 'row selected' : 'row'} onClick={pick.choose}>
                <strong>{pick.label}</strong>
                <span className="badge">{pick.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {(files.attachments.length > 0 || pastes.length > 0) && (
        <div className="chips">
          {pastes.map((paste, index) => (
            <button
              key={index}
              type="button"
              className="chip"
              title={`${paste.slice(0, PASTE_PREVIEW_CHARS)}\n\nClick to remove.`}
              onClick={() => {
                setPastes((previous) => previous.filter((_, at) => at !== index));
              }}
            >
              Pasted text {index + 1} · {paste.split('\n').length} lines ×
            </button>
          ))}
          {files.attachments.map((attachment) => (
            <button
              key={attachment.path}
              type="button"
              className="chip"
              title="Remove this file"
              onClick={() => {
                files.drop(attachment.path);
              }}
            >
              {attachment.name} ×
            </button>
          ))}
        </div>
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          attach(event.target.files ?? []);
          event.target.value = '';
        }}
      />
      <textarea
        aria-label="Message"
        rows={3}
        placeholder={props.placeholder}
        value={text}
        onKeyDown={onKeyDown}
        onPaste={(event) => {
          // A pasted screenshot or copied file becomes an attachment.
          if (event.clipboardData.files.length > 0) {
            event.preventDefault();
            attach(event.clipboardData.files);
            return;
          }
          const pasted = event.clipboardData.getData('text/plain');
          // A token is offered as a project secret instead of going to the agent.
          const found = files.secretNames === undefined ? undefined : findSecret(pasted);
          if (found !== undefined) {
            event.preventDefault();
            setOffer({ ...found, pasted });
            return;
          }
          // A long paste becomes a card, so the message stays readable.
          const long = pasted.split('\n').length > PASTE_LINES || pasted.length > PASTE_CHARS;
          if (long && pastes.length < MAX_PASTES) {
            event.preventDefault();
            setPastes((previous) => [...previous, pasted]);
          }
        }}
        onChange={(event) => {
          change(event.target.value);
        }}
      />
      <button
        type="button"
        title="Attach files"
        onClick={() => {
          picker.current?.click();
        }}
      >
        Attach
      </button>
      <button
        type="button"
        disabled={props.disabled}
        onClick={() => {
          submit(false);
        }}
      >
        {props.label}
      </button>
      {props.onSendNow && (
        <button
          type="button"
          title="Hand this to the agent while it works (Ctrl or Cmd + Enter)"
          onClick={() => {
            submit(true);
          }}
        >
          Send now
        </button>
      )}
    </div>
  );
}
