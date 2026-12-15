import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { DragEvent, MouseEvent } from 'react';

import type {
  AgentId,
  AgentInfo,
  ClientMessage,
  Conversation,
  ConversationStatus,
  FileEntry,
  FoundLine,
  GitDiff,
  GitStatus,
  OpenFile,
  Pin,
  ServerMessage,
  Thread,
} from '../shared/protocol.ts';
import { MAX_COMMENT, MAX_QUOTE, MAX_UPLOAD_BYTES } from '../shared/protocol.ts';
import { Reply } from './Markdown.tsx';
import { daemonHttp, folderKey, isRemoteClient } from './useDaemon.ts';
import { FormatBar, formatKey } from './DocFormat.tsx';
import type { Edit } from './DocFormat.tsx';
import { FindBar, findPattern, isReplaceKey, prefill, shownMatch, startFind, textMatches, TextMarks, useViewHighlights } from './FindBar.tsx';
import type { FindState } from './FindBar.tsx';

type Send = (message: ClientMessage) => void;

// The code editor is large, so it loads when a project file first opens.
const CodeEditor = lazy(async () => import('./CodeEditor.tsx'));

// Files dragged in from the computer are copied into a folder of the project,
// never replacing one. Folders cannot be dropped.
function useDropInto(projectId: string, folder: string, send: Send) {
  const [over, setOver] = useState(false);
  const [notice, setNotice] = useState('');
  const handlers = {
    onDragOver: (event: DragEvent) => {
      if (event.dataTransfer.types.includes('Files')) {
        event.preventDefault();
        event.stopPropagation();
        setOver(true);
      }
    },
    onDragLeave: () => {
      setOver(false);
    },
    onDrop: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes('Files')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOver(false);
      const items = [...event.dataTransfer.items];
      if (items.some((item) => item.webkitGetAsEntry()?.isDirectory === true)) {
        setNotice("Folders can't be dropped here. Drop the files inside them instead.");
        return;
      }
      const files = [...event.dataTransfer.files];
      const large = files.filter((file) => file.size > MAX_UPLOAD_BYTES);
      setNotice(
        large.length > 0
          ? `${large.map((file) => file.name).join(', ')}: files over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB cannot be dropped in.`
          : '',
      );
      for (const file of files.filter((each) => each.size <= MAX_UPLOAD_BYTES)) {
        const reader = new FileReader();
        reader.addEventListener('load', () => {
          // A data URL is "data:<type>;base64,<bytes>"; the daemon wants the bytes.
          const data = typeof reader.result === 'string' ? reader.result.split(',')[1] : undefined;
          if (data !== undefined) {
            send({ type: 'files.upload', projectId, folder, name: file.name, data });
          }
        });
        reader.readAsDataURL(file);
      }
    },
  };
  return { over, notice, handlers };
}

// What a folder's menu is doing: naming a new file or folder in it, renaming
// it, or asking before deleting it.
type FolderAction = { kind: 'file' | 'folder' | 'rename'; name: string } | { kind: 'delete' };

// A folder row of the project files: opens and closes, takes dropped files,
// and has a menu to add a file or folder in it, rename it or delete it.
function FolderRow(props: {
  projectId: string;
  path: string;
  name: string;
  pinned: boolean;
  open: boolean;
  onToggle: () => void;
  onOpen: () => void;
  send: Send;
}) {
  const { projectId, path, send } = props;
  const [action, setAction] = useState<FolderAction | undefined>();
  const drop = useDropInto(projectId, path, send);

  function commit() {
    if (!action || action.kind === 'delete') {
      return;
    }
    const name = action.name.trim();
    if (action.kind === 'rename') {
      if (name !== '' && name !== props.name) {
        send({ type: 'files.rename', projectId, doc: false, path, name });
      }
    } else if (name !== '') {
      send({ type: 'files.create', projectId, doc: false, folder: path, name, kind: action.kind });
      props.onOpen();
    }
    setAction(undefined);
  }

  function choose(event: MouseEvent<HTMLButtonElement>, next: FolderAction) {
    event.currentTarget.closest('details')?.removeAttribute('open');
    setAction(next);
  }

  return (
    <>
      <div className={drop.over ? 'treeRow dropping' : 'treeRow'} {...drop.handlers}>
        <button type="button" className="row" onClick={props.onToggle}>
          {`${props.open ? '▾' : '▸'} ${props.name}`}
        </button>
        <details className="menu small">
          <summary aria-label={`Actions for ${props.name}`}>...</summary>
          <div>
            <button
              type="button"
              onClick={(event) => {
                choose(event, { kind: 'file', name: '' });
              }}
            >
              New file
            </button>
            <button
              type="button"
              onClick={(event) => {
                choose(event, { kind: 'folder', name: '' });
              }}
            >
              New folder
            </button>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                send({ type: 'files.pin', projectId, doc: false, path, dir: true, pinned: !props.pinned });
              }}
            >
              {props.pinned ? 'Unpin' : 'Pin'}
            </button>
            {!isRemoteClient && (
              <button
                type="button"
                onClick={(event) => {
                  event.currentTarget.closest('details')?.removeAttribute('open');
                  send({ type: 'files.reveal', projectId, doc: false, path, how: 'show' });
                }}
              >
                Show in file manager
              </button>
            )}
            <button
              type="button"
              onClick={(event) => {
                choose(event, { kind: 'rename', name: props.name });
              }}
            >
              Rename
            </button>
            <button
              type="button"
              onClick={(event) => {
                choose(event, { kind: 'delete' });
              }}
            >
              Delete
            </button>
          </div>
        </details>
      </div>
      {drop.notice !== '' && <p className="hint">{drop.notice}</p>}
      {action && action.kind !== 'delete' && (
        <form
          className="treeForm"
          onSubmit={(event) => {
            event.preventDefault();
            commit();
          }}
        >
          <input
            aria-label={action.kind === 'rename' ? 'New folder name' : `Name of the new ${action.kind}`}
            placeholder={action.kind === 'rename' ? 'Folder name' : action.kind === 'file' ? 'File name' : 'Folder name'}
            maxLength={180}
            autoFocus
            value={action.name}
            onChange={(event) => {
              setAction({ kind: action.kind, name: event.target.value });
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setAction(undefined);
              }
            }}
          />
          <button type="submit">{action.kind === 'rename' ? 'Rename' : 'Create'}</button>
        </form>
      )}
      {action?.kind === 'delete' && (
        <div className="treeForm">
          <span>Delete {props.name} and everything in it for good?</span>
          <button
            type="button"
            onClick={() => {
              send({ type: 'files.delete', projectId, doc: false, path });
              setAction(undefined);
            }}
          >
            Delete
          </button>
          <button
            type="button"
            onClick={() => {
              setAction(undefined);
            }}
          >
            Cancel
          </button>
        </div>
      )}
    </>
  );
}

export type DocsMeta = { archived: Array<string>; folders: Array<string> };

// Pinned docs, files and folders, above the trees, in the order pinned. A
// pinned folder opens in place.
function Pinned(props: {
  projectId: string;
  pins: Array<Pin>;
  folders: Record<string, Array<FileEntry>>;
  openFile: OpenFile | undefined;
  send: Send;
}) {
  const { projectId, send } = props;
  const [expanded, setExpanded] = useState<Array<string>>([]);
  return (
    <>
      <h2>Pinned</h2>
      <ul className="tree">
        {props.pins.map((pin) => {
          const key = `${String(pin.doc)}:${pin.path}`;
          const open = expanded.includes(key);
          const selected = props.openFile?.doc === pin.doc && props.openFile.path === pin.path;
          return (
            <li key={key}>
              <div className="treeRow">
                <button
                  type="button"
                  className={selected ? 'row selected' : 'row'}
                  title={pin.doc ? `Doc ${pin.path}` : pin.path}
                  onClick={() => {
                    if (pin.dir) {
                      setExpanded(open ? expanded.filter((each) => each !== key) : [...expanded, key]);
                    } else {
                      send({ type: 'files.read', projectId, doc: pin.doc, path: pin.path });
                    }
                  }}
                >
                  {pin.dir ? `${open ? '▾' : '▸'} ` : ''}
                  {pin.doc ? `${pin.path} (doc)` : pin.path}
                </button>
                <button
                  type="button"
                  className="unpin"
                  aria-label={`Unpin ${pin.path}`}
                  title="Unpin"
                  onClick={() => {
                    send({ type: 'files.pin', projectId, doc: pin.doc, path: pin.path, dir: pin.dir, pinned: false });
                  }}
                >
                  x
                </button>
              </div>
              {pin.dir && open && (
                <FileTree
                  projectId={projectId}
                  doc={pin.doc}
                  path={pin.path}
                  folders={props.folders}
                  openPath={props.openFile?.doc === pin.doc ? props.openFile.path : undefined}
                  pins={props.pins}
                  send={send}
                />
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

// One folder of the tree. Its content is asked from the daemon when it first shows.
export function FileTree(props: {
  projectId: string;
  // True for the project's docs, false for the files of its folder.
  doc: boolean;
  path: string;
  folders: Record<string, Array<FileEntry>>;
  openPath: string | undefined;
  pins: Array<Pin>;
  send: Send;
}) {
  const { projectId, doc, path, send } = props;
  const entries = props.folders[folderKey(projectId, doc, path)];
  const [expanded, setExpanded] = useState<Array<string>>([]);
  const loaded = entries !== undefined;

  useEffect(() => {
    if (!loaded) {
      send({ type: 'files.list', projectId, doc, path });
    }
  }, [loaded, projectId, doc, path, send]);

  if (!entries) {
    return <p className="empty">Loading</p>;
  }
  return (
    <ul className="tree">
      {entries.length === 0 && <li className="empty">Empty folder</li>}
      {entries.map((entry) => {
        const full = path === '' ? entry.name : `${path}/${entry.name}`;
        const open = expanded.includes(entry.name);
        const toggle = () => {
          setExpanded(open ? expanded.filter((name) => name !== entry.name) : [...expanded, entry.name]);
        };
        return (
          <li key={entry.name}>
            {entry.dir && !doc ? (
              <FolderRow
                projectId={projectId}
                path={full}
                name={entry.name}
                pinned={props.pins.some((pin) => !pin.doc && pin.path === full)}
                open={open}
                onToggle={toggle}
                onOpen={() => {
                  if (!open) {
                    toggle();
                  }
                }}
                send={send}
              />
            ) : (
              <button
                type="button"
                className={full === props.openPath ? 'row selected' : 'row'}
                onClick={() => {
                  if (entry.dir) {
                    toggle();
                  } else {
                    send({ type: 'files.read', projectId, doc, path: full });
                  }
                }}
              >
                {entry.dir ? `${open ? '▾' : '▸'} ${entry.name}` : entry.name}
              </button>
            )}
            {entry.dir && open && <FileTree {...props} path={full} />}
          </li>
        );
      })}
    </ul>
  );
}

// Whether each file was last shown formatted or as text, so the choice holds
// when the editor opens again, as it does after every save.
const readingChoice = new Map<string, boolean>();

// A plain text editor for one project file. Saving is refused by the daemon if
// the file changed on disk since it was opened.
// `line`, from Find in project, is selected and scrolled to when the file opens.
export function FileEditor({
  file,
  line,
  versions,
  version,
  threads,
  agents,
  conversations,
  onOpenConversation,
  pinned,
  docsMeta,
  onArchived,
  send,
}: {
  file: OpenFile;
  pinned: boolean;
  // For Ask in a comment thread: the installed agents, and the project's
  // conversations, to show whether the one asked is still answering.
  agents: Array<AgentInfo>;
  conversations: Array<Conversation>;
  onOpenConversation: (conversation: Conversation) => void;
  // The doc's comment threads; undefined for a project file.
  threads: Array<Thread> | undefined;
  line: number | undefined;
  versions: Extract<ServerMessage, { type: 'doc.versions' }> | undefined;
  version: Extract<ServerMessage, { type: 'doc.version' }> | undefined;
  // The project's archived docs and doc folders.
  docsMeta: DocsMeta | undefined;
  onArchived: (path: string) => void;
  send: Send;
}) {
  const [text, setText] = useState(file.content);
  const [showVersions, setShowVersions] = useState(false);
  // Docs open as formatted Markdown, other files as text; a line found with
  // Find in project opens the text so it can be selected.
  const markdown = file.doc || file.path.toLowerCase().endsWith('.md');
  // An HTML page can be shown as a browser would, beside its text.
  const page = file.preview !== undefined && file.image !== true;
  const viewKey = `${file.projectId}:${String(file.doc)}:${file.path}`;
  const [reading, setReading] = useState(line === undefined && (readingChoice.get(viewKey) ?? file.doc));
  // Rename and Delete ask in a row under the header.
  const [action, setAction] = useState<'rename' | 'move' | 'delete' | undefined>();
  const fileName = file.path.split('/').at(-1) ?? file.path;
  const parent = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
  const [moveTo, setMoveTo] = useState(parent);
  const archived = file.doc && (docsMeta?.archived.includes(file.path) ?? false);
  const [newName, setNewName] = useState(fileName);
  const where = { projectId: file.projectId, doc: file.doc, path: file.path };
  const [showComments, setShowComments] = useState(true);
  // The words selected in the editor, and the comment being written on them.
  const [selected, setSelected] = useState('');
  // Where the caret is in the text, for the style menu.
  const [caret, setCaret] = useState(0);
  const [quote, setQuote] = useState<string | undefined>();
  const openThreads = (threads ?? []).filter((thread) => !thread.resolved).length;

  useEffect(() => {
    if (file.doc) {
      send({ type: 'doc.comments', projectId: file.projectId, path: file.path });
    }
  }, [file.doc, file.projectId, file.path, send]);
  const mine = (answer: { projectId: string; path: string } | undefined) =>
    answer?.projectId === file.projectId && answer.path === file.path;
  const listed = mine(versions) ? versions?.versions : undefined;
  const shown = mine(version) ? version : undefined;
  const changed = text !== file.content;
  const saveFirst = changed ? "Save this file's changes before duplicating, moving, archiving or deleting it." : undefined;
  const area = useRef<HTMLTextAreaElement>(null);
  // Find in doc: in the formatted view it only finds; in the text it also replaces.
  const [find, setFind] = useState<FindState | undefined>();
  const [findOpened, setFindOpened] = useState(0);
  const view = useRef<HTMLDivElement>(null);
  const marks = useRef<HTMLDivElement>(null);
  const findable = file.image !== true && (reading ? !page : file.doc);
  const pattern = findable ? findPattern(find) : undefined;
  const inText = find !== undefined && findable && !reading;
  const matches = inText ? textMatches(text, pattern) : [];
  const viewCount = useViewHighlights(view, reading ? pattern : undefined, find?.current ?? 0, text);
  const findCount = reading ? viewCount : matches.length;
  const matchShown = shownMatch(find, findCount);

  function openFind(replacing: boolean) {
    // Reopening keeps the options chosen.
    const query = prefill(selected) || (find?.query ?? '');
    setFind(
      find === undefined
        ? startFind(query, replacing)
        : { ...find, query, current: 0, replacing: replacing || find.replacing },
    );
    setFindOpened(findOpened + 1);
  }

  // Puts a value in place of part of the text as if typed, so the text
  // area's undo takes each replacement back.
  function replaceRange(start: number, end: number, value: string) {
    const editor = area.current;
    if (editor === null) {
      return;
    }
    editor.focus();
    editor.setSelectionRange(start, end);
    const typed =
      value === '' ? document.execCommand('delete', false) : document.execCommand('insertText', false, value);
    if (!typed) {
      setText(text.slice(0, start) + value + text.slice(end));
    }
  }

  // Applies a formatting change as typed, then selects what it names.
  function applyFormat(change: Edit) {
    replaceRange(change.from, change.to, change.value);
    area.current?.setSelectionRange(change.selStart, change.selEnd);
    setCaret(change.selStart);
  }

  // Keeps the shown match in view in the text.
  useEffect(() => {
    const mark = marks.current?.querySelector<HTMLElement>('mark.current');
    const editor = area.current;
    if (mark === null || mark === undefined || editor === null || marks.current === null) {
      return;
    }
    if (mark.offsetTop < editor.scrollTop || mark.offsetTop + mark.offsetHeight > editor.scrollTop + editor.clientHeight) {
      editor.scrollTop = mark.offsetTop - editor.clientHeight / 2;
    }
    if (mark.offsetLeft < editor.scrollLeft || mark.offsetLeft + mark.offsetWidth > editor.scrollLeft + editor.clientWidth) {
      editor.scrollLeft = mark.offsetLeft - editor.clientWidth / 2;
    }
    marks.current.scrollTop = editor.scrollTop;
    marks.current.scrollLeft = editor.scrollLeft;
  }, [find]);

  useEffect(() => {
    const element = area.current;
    if (line === undefined || !element) {
      return;
    }
    const lines = element.value.split('\n');
    const start = lines.slice(0, line - 1).reduce((total, each) => total + each.length + 1, 0);
    element.focus();
    element.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
    const height = Number.parseFloat(getComputedStyle(element).lineHeight) || 20;
    element.scrollTop = Math.max(0, (line - 4) * height);
  }, [line]);

  function save() {
    send({
      type: 'files.write',
      projectId: file.projectId,
      doc: file.doc,
      path: file.path,
      content: text,
      mtime: file.mtime,
    });
  }

  return (
    <section className="conversation">
      <header>
        <h2>{file.path}</h2>
        <span className="badge">
          {file.doc ? 'Doc · ' : ''}
          {changed ? 'Unsaved changes' : 'Saved'}
        </span>
        {(markdown || page) && (
          <button
            type="button"
            title={
              page
                ? reading
                  ? 'Edit the HTML text.'
                  : 'Show the page as a browser would, with its scripts, in a sandbox.'
                : reading
                  ? 'Edit the Markdown text.'
                  : 'Show the Markdown formatted.'
            }
            onClick={() => {
              readingChoice.set(viewKey, !reading);
              setReading(!reading);
              setSelected('');
            }}
          >
            {reading ? 'Edit' : page ? 'Preview' : 'Read'}
          </button>
        )}
        {findable && (
          <button
            type="button"
            title="Find in doc (Ctrl+F)"
            aria-pressed={find !== undefined}
            onClick={() => {
              if (find === undefined) {
                openFind(false);
              } else {
                setFind(undefined);
              }
            }}
          >
            Find
          </button>
        )}
        {file.doc && (
          <button
            type="button"
            disabled={selected === ''}
            title="Select words in the doc to comment on them."
            onClick={() => {
              setQuote(selected);
              setShowComments(true);
            }}
          >
            Comment
          </button>
        )}
        {file.doc && (threads ?? []).length > 0 && (
          <button
            type="button"
            onClick={() => {
              setShowComments(!showComments);
            }}
          >
            {showComments ? 'Hide comments' : 'Comments'} ({openThreads})
          </button>
        )}
        {file.doc && (
          <button
            type="button"
            onClick={() => {
              if (!showVersions) {
                send({ type: 'doc.versions', projectId: file.projectId, path: file.path });
              }
              setShowVersions(!showVersions);
            }}
          >
            {showVersions ? 'Hide versions' : 'Versions'}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            send({ type: 'files.read', projectId: file.projectId, doc: file.doc, path: file.path });
          }}
        >
          Reload
        </button>
        <details className="menu">
          <summary title={saveFirst}>File</summary>
          <div>
            <button
              type="button"
              // An archived doc keeps a pin it had, but cannot get a new one.
              disabled={archived && !pinned}
              title={archived && !pinned ? 'Restore this doc to pin it.' : undefined}
              onClick={(event) => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                send({ type: 'files.pin', ...where, dir: false, pinned: !pinned });
              }}
            >
              {pinned ? 'Unpin' : 'Pin'}
            </button>
            {file.doc && (
              <>
                <button
                  type="button"
                  disabled={changed}
                  title={saveFirst}
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    setMoveTo(parent);
                    setAction(action === 'move' ? undefined : 'move');
                  }}
                >
                  Move to...
                </button>
                <button
                  type="button"
                  disabled={changed}
                  title={saveFirst ?? (archived ? undefined : 'Put it away: it leaves the docs list and agents stop seeing it.')}
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    send({ type: 'docs.archive', projectId: file.projectId, path: file.path, archived: !archived });
                    if (!archived) {
                      onArchived(file.path);
                    }
                  }}
                >
                  {archived ? 'Restore' : 'Archive'}
                </button>
              </>
            )}
            {!isRemoteClient && (
              <>
                <button
                  type="button"
                  title="Open it in the app this computer uses for this kind of file. Save your changes here first."
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    send({ type: 'files.reveal', ...where, how: 'open' });
                  }}
                >
                  Open in default app
                </button>
                <button
                  type="button"
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    send({ type: 'files.reveal', ...where, how: 'show' });
                  }}
                >
                  Show in file manager
                </button>
              </>
            )}
            <button
              type="button"
              disabled={changed}
              title={saveFirst}
              onClick={(event) => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                send({ type: 'files.duplicate', ...where });
              }}
            >
              Duplicate
            </button>
            <button
              type="button"
              disabled={changed}
              title={saveFirst}
              onClick={(event) => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                setNewName(fileName);
                setAction(action === 'rename' ? undefined : 'rename');
              }}
            >
              Rename
            </button>
            <button
              type="button"
              disabled={changed}
              title={saveFirst}
              onClick={(event) => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                setAction(action === 'delete' ? undefined : 'delete');
              }}
            >
              Delete
            </button>
          </div>
        </details>
        {file.image !== true && (
          <button type="button" disabled={!changed} onClick={save}>
            Save
          </button>
        )}
      </header>
      {action === 'rename' && (
        <form
          className="toolbar fileAction"
          onSubmit={(event) => {
            event.preventDefault();
            if (newName.trim() !== '' && newName.trim() !== fileName) {
              send({ type: 'files.rename', ...where, name: newName.trim() });
            }
            setAction(undefined);
          }}
        >
          <input
            aria-label="New name"
            maxLength={180}
            value={newName}
            autoFocus
            onChange={(event) => {
              setNewName(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setAction(undefined);
              }
            }}
          />
          <button type="submit">Save name</button>
          <button
            type="button"
            onClick={() => {
              setAction(undefined);
            }}
          >
            Cancel
          </button>
          {!file.doc && newName.includes('.') && fileName.includes('.') &&
            newName.split('.').at(-1) !== fileName.split('.').at(-1) && (
              <span className="hint">
                Changing the extension changes how apps open this file. It does not convert its contents.
              </span>
            )}
        </form>
      )}
      {archived && (
        <div className="toolbar fileAction">
          <span>Archived doc. Agents do not see it, and it is not in the docs list.</span>
          <button
            type="button"
            disabled={changed}
            title={changed ? "Save this doc's changes before restoring it." : undefined}
            onClick={() => {
              send({ type: 'docs.archive', projectId: file.projectId, path: file.path, archived: false });
            }}
          >
            Restore
          </button>
        </div>
      )}
      {action === 'move' && (
        <form
          className="toolbar fileAction"
          onSubmit={(event) => {
            event.preventDefault();
            send({ type: 'files.move', ...where, folder: moveTo });
            setAction(undefined);
          }}
        >
          <label>
            Move {fileName} to{' '}
            <select
              value={moveTo}
              onChange={(event) => {
                setMoveTo(event.target.value);
              }}
            >
              <option value="">Your docs</option>
              {(docsMeta?.folders ?? []).map((folder) => (
                <option key={folder} value={folder}>
                  {folder}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={moveTo === parent}>
            Move
          </button>
          <button
            type="button"
            onClick={() => {
              setAction(undefined);
            }}
          >
            Cancel
          </button>
        </form>
      )}
      {action === 'delete' && (
        <div className="toolbar fileAction">
          <span>
            Delete {fileName} for good? {file.doc ? 'Its versions and comments go with it. ' : ''}This cannot be undone.
          </span>
          <button
            type="button"
            onClick={() => {
              send({ type: 'files.delete', ...where });
              setAction(undefined);
            }}
          >
            Delete
          </button>
          <button
            type="button"
            onClick={() => {
              setAction(undefined);
            }}
          >
            Cancel
          </button>
        </div>
      )}
      {showVersions && (
        <div className="versions">
          {listed?.length === 0 && <p className="empty">No earlier versions. One is kept each time the doc changes.</p>}
          <ul>
            {(listed ?? []).map((entry) => (
              <li key={entry.id} className={shown?.id === entry.id ? 'selected' : ''}>
                <button
                  type="button"
                  className="row"
                  onClick={() => {
                    send({ type: 'doc.version', projectId: file.projectId, path: file.path, id: entry.id });
                  }}
                >
                  Replaced {new Date(entry.at).toLocaleString()}
                </button>
              </li>
            ))}
          </ul>
          {shown && (
            <div>
              <button
                type="button"
                title="The version goes into the editor as unsaved changes. Save keeps it; the text it replaces becomes a version too."
                onClick={() => {
                  setText(shown.content);
                }}
              >
                Put in editor
              </button>
              <pre>{shown.content}</pre>
            </div>
          )}
        </div>
      )}
      {find !== undefined && findable && (
        <FindBar
          key={findOpened}
          find={find}
          onChange={setFind}
          count={findCount}
          current={matchShown}
          onReplace={
            inText
              ? (value) => {
                  const match = matches[matchShown];
                  if (match !== undefined) {
                    replaceRange(match[0], match[1], value);
                  }
                }
              : undefined
          }
          onReplaceAll={
            inText && pattern !== undefined
              ? (value) => {
                  const replaced = text.replace(pattern, () => value);
                  replaceRange(0, text.length, replaced);
                  return { replaced: matches.length, text: replaced };
                }
              : undefined
          }
          text={text}
          onClose={() => {
            setFind(undefined);
          }}
        />
      )}
      <div
        className="docBody"
        onKeyDown={(event) => {
          if (!findable) {
            return;
          }
          const replacing = !reading && isReplaceKey(event);
          if (replacing || ((event.ctrlKey || event.metaKey) && !event.altKey && event.code === 'KeyF')) {
            event.preventDefault();
            openFind(replacing);
          }
        }}
      >
        {file.image === true && file.preview !== undefined && (
          <div className="imageView">
            <img src={daemonHttp(file.preview)} alt={file.path} />
          </div>
        )}
        {reading && page && file.preview !== undefined && (
          <iframe
            className="pagePreview"
            title={`Preview of ${file.path}`}
            src={daemonHttp(file.preview)}
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
          />
        )}
        {reading && !page && (
          <div
            ref={view}
            className="rendered"
            // Focusable, so Ctrl+F reaches the doc after a click in it.
            tabIndex={0}
            onMouseUp={(event) => {
              // Words selected in the formatted doc can be commented on too.
              const selection = globalThis.getSelection();
              const container = event.currentTarget;
              setSelected(
                selection && container.contains(selection.anchorNode)
                  ? selection.toString().trim().slice(0, MAX_QUOTE)
                  : '',
              );
            }}
          >
            {text.trim() === '' ? <p className="empty">This doc is empty. Edit to write in it.</p> : <Reply text={text} />}
          </div>
        )}
        {!reading && !file.doc && file.image !== true && (
          <Suspense fallback={<p className="empty">Loading the editor</p>}>
            <CodeEditor path={file.path} text={text} line={line} onChange={setText} onSave={save} />
          </Suspense>
        )}
        {!reading && file.doc && (
          <div className="docEdit">
            <FormatBar area={area} text={text} caret={caret} apply={applyFormat} />
          <div className="textLayer">
            {inText && <TextMarks text={text} matches={matches} current={matchShown} marks={marks} />}
            <textarea
              ref={area}
              className="editor"
              aria-label={`Contents of ${file.path}`}
              spellCheck={false}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
              }}
              onSelect={(event) => {
                const element = event.currentTarget;
                setSelected(element.value.slice(element.selectionStart, element.selectionEnd).trim().slice(0, MAX_QUOTE));
                setCaret(element.selectionStart);
              }}
              onKeyDown={(event) => {
                if (event.key === 's' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  save();
                  return;
                }
                const change = formatKey(event);
                if (change !== undefined) {
                  event.preventDefault();
                  applyFormat(change);
                }
              }}
              onScroll={(event) => {
                if (marks.current !== null) {
                  marks.current.scrollTop = event.currentTarget.scrollTop;
                  marks.current.scrollLeft = event.currentTarget.scrollLeft;
                }
              }}
            />
          </div>
          </div>
        )}
        {file.doc && showComments && (quote !== undefined || (threads ?? []).length > 0) && (
          <Comments
            file={file}
            text={text}
            threads={threads ?? []}
            agents={agents}
            conversations={conversations}
            onOpenConversation={onOpenConversation}
            quote={quote}
            onQuoteDone={() => {
              setQuote(undefined);
            }}
            send={send}
          />
        )}
      </div>
    </section>
  );
}

const BUSY = new Set<ConversationStatus>(['working', 'needs-input', 'waiting', 'watching']);

function agentName(agents: Array<AgentInfo>, author: string): string {
  return agents.find((agent) => agent.id === author)?.name ?? author;
}

// Where the agent last asked in a thread stands: answering, done without an
// answer, or answered, with its conversation one click away.
function Asked(props: {
  thread: Thread;
  agents: Array<AgentInfo>;
  conversations: Array<Conversation>;
  onOpen: (conversation: Conversation) => void;
  send: Send;
}) {
  const { asked } = props.thread;
  const conversation = props.conversations.find((each) => each.id === asked?.conversationId);
  if (!asked || !conversation) {
    return null;
  }
  const answered = props.thread.comments.some((comment) => comment.author === asked.agent && comment.at >= asked.at);
  const working = BUSY.has(conversation.status);
  return (
    <div className="toolbar hint">
      {working ? (
        <>
          <span>{agentName(props.agents, asked.agent)} is replying...</span>
          <button
            type="button"
            onClick={() => {
              props.send({ type: 'conversation.stop', conversationId: conversation.id });
            }}
          >
            Stop
          </button>
        </>
      ) : (
        !answered && <span>No reply here yet.</span>
      )}
      <button
        type="button"
        onClick={() => {
          props.onOpen(conversation);
        }}
      >
        Open conversation
      </button>
    </div>
  );
}

// The comment threads in a doc's margin: open ones first, then resolved ones.
function Comments(props: {
  file: OpenFile;
  text: string;
  threads: Array<Thread>;
  agents: Array<AgentInfo>;
  conversations: Array<Conversation>;
  onOpenConversation: (conversation: Conversation) => void;
  // Words picked for a new thread, until it is posted or cancelled.
  quote: string | undefined;
  onQuoteDone: () => void;
  send: Send;
}) {
  const { file, send } = props;
  const [draft, setDraft] = useState('');
  const [replies, setReplies] = useState<Record<string, string>>({});
  // The agent each thread's Ask goes to, when picked; otherwise the daemon picks.
  const [askAs, setAskAs] = useState<Record<string, AgentId>>({});
  const where = { projectId: file.projectId, path: file.path };
  const ordered = [
    ...props.threads.filter((thread) => !thread.resolved),
    ...props.threads.filter((thread) => thread.resolved),
  ];

  function post() {
    if (props.quote !== undefined && draft.trim() !== '') {
      send({ type: 'doc.comment', ...where, quote: props.quote, text: draft.trim() });
      setDraft('');
      props.onQuoteDone();
    }
  }

  return (
    <aside className="comments" aria-label="Comments">
      {props.quote !== undefined && (
        <form
          className="thread"
          onSubmit={(event) => {
            event.preventDefault();
            post();
          }}
        >
          <blockquote>{props.quote}</blockquote>
          <textarea
            aria-label="New comment"
            maxLength={MAX_COMMENT}
            value={draft}
            autoFocus
            onChange={(event) => {
              setDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                post();
              }
            }}
          />
          <div className="toolbar">
            <button type="submit" disabled={draft.trim() === ''}>
              Comment
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft('');
                props.onQuoteDone();
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {ordered.map((thread) => {
        const reply = replies[thread.id] ?? '';
        return (
          <div key={thread.id} className={thread.resolved ? 'thread resolved' : 'thread'}>
            <div className="toolbar">
              <blockquote>{thread.quote}</blockquote>
              <button
                type="button"
                onClick={() => {
                  send({ type: 'doc.resolve', ...where, threadId: thread.id, resolved: !thread.resolved });
                }}
              >
                {thread.resolved ? 'Reopen' : 'Resolve'}
              </button>
            </div>
            {!props.text.includes(thread.quote) && <p className="hint">These words are no longer in the doc.</p>}
            {!thread.resolved &&
              thread.comments.map((comment) => (
                <p key={comment.id}>
                  <strong>{agentName(props.agents, comment.author)}</strong> {comment.text}
                </p>
              ))}
            {!thread.resolved && (
              <Asked
                thread={thread}
                agents={props.agents}
                conversations={props.conversations}
                onOpen={props.onOpenConversation}
                send={send}
              />
            )}
            {!thread.resolved && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  send({ type: 'doc.reply', ...where, threadId: thread.id, text: reply.trim() });
                  setReplies({ ...replies, [thread.id]: '' });
                }}
              >
                <input
                  aria-label="Reply"
                  placeholder="Reply"
                  maxLength={MAX_COMMENT}
                  value={reply}
                  onChange={(event) => {
                    setReplies({ ...replies, [thread.id]: event.target.value });
                  }}
                />
                <button type="submit" disabled={reply.trim() === ''}>
                  Reply
                </button>
              </form>
            )}
            {!thread.resolved && props.agents.length > 0 && (
              <div className="toolbar">
                <button
                  type="button"
                  title="Has an agent answer in this thread."
                  onClick={() => {
                    const message: ClientMessage = { type: 'doc.ask', ...where, threadId: thread.id };
                    const agent = askAs[thread.id];
                    if (agent) {
                      message.agent = agent;
                    }
                    send(message);
                  }}
                >
                  Ask
                </button>
                <select
                  aria-label="Agent to ask"
                  value={askAs[thread.id] ?? ''}
                  onChange={(event) => {
                    const agent = props.agents.find((each) => each.id === event.target.value);
                    const next = { ...askAs };
                    if (agent) {
                      next[thread.id] = agent.id;
                    } else {
                      delete next[thread.id];
                    }
                    setAskAs(next);
                  }}
                >
                  <option value="">{thread.asked ? 'Last agent asked' : 'Default agent'}</option>
                  {props.agents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        );
      })}
    </aside>
  );
}

// The uncommitted changes of a project: its branch and one row per changed file.
export function Changes(props: {
  projectId: string;
  // Changes when an agent finished working here, to load the list again.
  revision: number;
  status: GitStatus | undefined;
  openPath: string | undefined;
  send: Send;
}) {
  const { projectId, revision, status, send } = props;
  const [newBranch, setNewBranch] = useState('');

  useEffect(() => {
    send({ type: 'git.status', projectId });
  }, [projectId, revision, send]);

  if (!status) {
    return <p className="empty">Loading</p>;
  }
  if (!status.repo) {
    return <p className="empty">This folder is not a git repository.</p>;
  }
  return (
    <section>
      <div className="toolbar">
        <select
          aria-label="Branch"
          value={status.branch}
          onChange={(event) => {
            send({ type: 'git.switch', projectId, branch: event.target.value, create: false });
          }}
        >
          {/* A repository with no commit yet has a branch that git does not list. */}
          {!status.branches.includes(status.branch) && <option value={status.branch}>{status.branch}</option>}
          {status.branches.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            send({ type: 'git.status', projectId });
          }}
        >
          Refresh
        </button>
      </div>
      <div className="toolbar">
        <button
          type="button"
          title="Bring in new commits from the remote. Only fast-forwards."
          onClick={() => {
            send({ type: 'git.pull', projectId });
          }}
        >
          Pull{status.behind > 0 ? ` (${status.behind})` : ''}
        </button>
        <button
          type="button"
          title="Send this branch's commits to the remote. Never forces."
          onClick={() => {
            send({ type: 'git.push', projectId });
          }}
        >
          Push{status.ahead > 0 ? ` (${status.ahead})` : ''}
        </button>
        <span className="badge">{status.upstream === '' ? 'Not on a remote yet' : status.upstream}</span>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (newBranch.trim() !== '') {
            send({ type: 'git.switch', projectId, branch: newBranch, create: true });
            setNewBranch('');
          }
        }}
      >
        <input
          aria-label="Name of a new branch"
          placeholder="New branch name"
          value={newBranch}
          onChange={(event) => {
            setNewBranch(event.target.value);
          }}
        />
        <button type="submit">Create</button>
      </form>
      {status.worktrees.length > 0 && (
        <>
          <h2>Worktrees</h2>
          <ul>
            {status.worktrees.map((name) => (
              <li key={name}>
                <span className="row">{name}</span>
                <button
                  type="button"
                  className="quiet"
                  title={`Merge the commits of ${name} into ${status.branch}. Uncommitted work in the worktree stays there.`}
                  onClick={() => {
                    send({ type: 'worktree.merge', projectId, name });
                  }}
                >
                  Merge
                </button>
                <button
                  type="button"
                  className="quiet"
                  title="Remove the folder. The branch and its commits stay."
                  onClick={() => {
                    send({ type: 'worktree.remove', projectId, name });
                  }}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <h2>Changes in the project folder</h2>
        </>
      )}
      {status.changes.length === 0 && <p className="empty">No uncommitted changes.</p>}
      <ul className="tree">
        {status.changes.map((change) => (
          <li key={change.path}>
            <button
              type="button"
              className={change.path === props.openPath ? 'row selected' : 'row'}
              onClick={() => {
                send({ type: 'git.diff', projectId, path: change.path });
              }}
            >
              {change.path} <span className={`badge ${change.kind}`}>{change.kind}</span>
            </button>
          </li>
        ))}
      </ul>
      {status.commits.length > 0 && (
        <>
          <h2>History of {status.branch}</h2>
          <ul>
            {status.commits.map((commit) => (
              <li key={commit.hash}>
                <button
                  type="button"
                  className={commit.hash === props.openPath ? 'row selected' : 'row'}
                  title={`${commit.hash} by ${commit.author}`}
                  onClick={() => {
                    send({ type: 'git.show', projectId, hash: commit.hash });
                  }}
                >
                  <strong>{commit.subject}</strong>
                  <span className="badge">
                    {commit.author} · {new Date(commit.at).toLocaleString()}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function lineClass(line: string): string {
  if (line.startsWith('+') && !line.startsWith('+++')) {
    return 'added';
  }
  if (line.startsWith('-') && !line.startsWith('---')) {
    return 'removed';
  }
  return line.startsWith('@@') ? 'hunk' : '';
}

export function DiffView({ diff }: { diff: GitDiff }) {
  const lines = diff.diff.split('\n');
  return (
    <section className="conversation">
      <header>
        <h2>{diff.commit ? diff.commit.subject : diff.path}</h2>
        <span className="badge">{diff.commit ? `Commit ${diff.commit.hash}` : 'Uncommitted changes'}</span>
      </header>
      <pre className="diff">
        {diff.diff === '' && 'No differences to show for this file.'}
        {lines.map((line, index) => (
          // Lines of a diff have no identity of their own; their position is stable.
          <span key={index} className={lineClass(line)}>
            {line}
            {'\n'}
          </span>
        ))}
      </pre>
    </section>
  );
}

// The Files section: the project's docs first, then the files of its folder.
export function FilesSection(props: {
  projectId: string;
  pins: Array<Pin>;
  docsMeta: DocsMeta | undefined;
  // The doc just archived here, for Undo.
  archivedNotice: string | undefined;
  onNoticeDone: () => void;
  folders: Record<string, Array<FileEntry>>;
  openFile: OpenFile | undefined;
  found: Extract<ServerMessage, { type: 'files.found' }> | undefined;
  archivedFound: Extract<ServerMessage, { type: 'docs.archived.found' }> | undefined;
  onOpenLine: (line: FoundLine) => void;
  send: Send;
}) {
  const { projectId, send } = props;
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [archivedQuery, setArchivedQuery] = useState('');
  const archived = props.docsMeta?.archived ?? [];
  // Names match at once; the daemon's answer, once it comes, also brings the
  // docs whose text holds the words.
  const wanted = archivedQuery.trim().toLowerCase();
  const textMatches =
    props.archivedFound?.projectId === projectId && props.archivedFound.query.trim().toLowerCase() === wanted
      ? new Set(props.archivedFound.paths)
      : undefined;
  const archivedShown = archived.filter(
    (path) => wanted === '' || path.toLowerCase().includes(wanted) || textMatches?.has(path) === true,
  );

  useEffect(() => {
    send({ type: 'docs.meta', projectId });
  }, [projectId, send]);
  const [newEntry, setNewEntry] = useState('');
  const rootDrop = useDropInto(projectId, '', send);

  // "src/util.ts" makes util.ts in the src folder, which must exist.
  function createEntry(kind: 'file' | 'folder') {
    const parts = newEntry.trim().split('/');
    const entryName = parts.pop() ?? '';
    if (entryName.trim() === '') {
      return;
    }
    send({ type: 'files.create', projectId, doc: false, folder: parts.join('/'), name: entryName, kind });
    setNewEntry('');
  }
  const found = props.found?.projectId === projectId ? props.found : undefined;

  // "Research/Interviews" makes Interviews in the Research folder, which must exist.
  function createDoc(kind: 'file' | 'folder') {
    const parts = name.trim().split('/');
    const docName = parts.pop() ?? '';
    if (docName.trim() === '') {
      return;
    }
    send({ type: 'files.create', projectId, doc: true, folder: parts.join('/'), name: docName, kind });
    setName('');
  }

  return (
    <section>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (query.trim() !== '') {
            send({ type: 'files.find', projectId, query: query.trim() });
          }
        }}
      >
        <input
          aria-label="Find in project"
          placeholder="Find in project"
          maxLength={200}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
        <button type="submit" disabled={query.trim() === ''}>
          Find
        </button>
      </form>
      {found && (
        <div className="found">
          <p className="hint">
            {found.lines.length === 0
              ? `Nothing found for "${found.query}".`
              : `${found.lines.length}${found.more ? '+' : ''} ${found.lines.length === 1 ? 'line' : 'lines'} with "${found.query}"${found.more ? ', the first ones shown' : ''}.`}
          </p>
          <ul>
            {found.lines.map((line) => (
              <li key={`${String(line.doc)}:${line.path}:${line.line}`}>
                <button
                  type="button"
                  className="row"
                  onClick={() => {
                    props.onOpenLine(line);
                  }}
                >
                  <span className="hint">
                    {line.doc ? 'Doc · ' : ''}
                    {line.path}:{line.line}
                  </span>
                  <code>{line.text}</code>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {props.pins.length > 0 && (
        <Pinned projectId={projectId} pins={props.pins} folders={props.folders} openFile={props.openFile} send={send} />
      )}
      <div className="sectionHead">
        <h2>{showArchived ? 'Archived docs' : 'Docs'}</h2>
        <button
          type="button"
          className="linkButton"
          onClick={() => {
            setShowArchived(!showArchived);
            setArchivedQuery('');
          }}
        >
          {showArchived ? 'Back to docs' : `Archived${archived.length > 0 ? ` (${String(archived.length)})` : ''}`}
        </button>
      </div>
      {showArchived ? (
        <>
          {archived.length === 0 ? (
            <p className="empty">Your archive is empty.</p>
          ) : (
            <>
              <input
                aria-label="Search archived docs"
                placeholder="Search archived docs..."
                value={archivedQuery}
                onChange={(event) => {
                  setArchivedQuery(event.target.value);
                  if (event.target.value.trim() !== '') {
                    send({ type: 'docs.archived.search', projectId, query: event.target.value });
                  }
                }}
              />
              {archivedShown.length === 0 && textMatches !== undefined && (
                <p className="empty">{`No archived doc has "${archivedQuery.trim()}" in its name or text.`}</p>
              )}
              <ul className="tree">
                {archivedShown.map((path) => (
                    <li key={path}>
                      <div className="treeRow">
                        <button
                          type="button"
                          className={props.openFile?.doc === true && props.openFile.path === path ? 'row selected' : 'row'}
                          onClick={() => {
                            send({ type: 'files.read', projectId, doc: true, path });
                          }}
                        >
                          {path}
                        </button>
                        <button
                          type="button"
                          className="linkButton"
                          onClick={() => {
                            send({ type: 'docs.archive', projectId, path, archived: false });
                          }}
                        >
                          Restore
                        </button>
                      </div>
                    </li>
                  ))}
              </ul>
            </>
          )}
        </>
      ) : (
        <>
          <p className="empty">A doc named instructions.md is given to every agent in this project.</p>
          <FileTree
            projectId={projectId}
            doc
            path=""
            folders={props.folders}
            openPath={props.openFile?.doc === true ? props.openFile.path : undefined}
            pins={props.pins}
            send={send}
          />
          {props.archivedNotice !== undefined && (
            <p className="notice">
              {props.archivedNotice.split('/').at(-1)} archived.{' '}
              <button
                type="button"
                className="linkButton"
                onClick={() => {
                  send({ type: 'docs.archive', projectId, path: props.archivedNotice ?? '', archived: false });
                  props.onNoticeDone();
                }}
              >
                Undo
              </button>{' '}
              <button type="button" className="linkButton" aria-label="Dismiss" onClick={props.onNoticeDone}>
                x
              </button>
            </p>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              createDoc('file');
            }}
          >
            <input
              aria-label="Name of a new doc or doc folder"
              placeholder="New doc or folder"
              title="Use a path such as Research/Interviews to put it in a folder."
              value={name}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
            <button type="submit" disabled={name.trim() === ''}>
              Doc
            </button>
            <button
              type="button"
              disabled={name.trim() === ''}
              onClick={() => {
                createDoc('folder');
              }}
            >
              Folder
            </button>
          </form>
        </>
      )}
      <div className={rootDrop.over ? 'dropping' : ''} {...rootDrop.handlers}>
        <h2 title="Drop files from your computer here to copy them into the project.">Project files</h2>
        {rootDrop.notice !== '' && <p className="hint">{rootDrop.notice}</p>}
        <FileTree
          projectId={projectId}
          doc={false}
          path=""
          folders={props.folders}
          openPath={props.openFile?.doc === false ? props.openFile.path : undefined}
          pins={props.pins}
          send={send}
        />
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          createEntry('file');
        }}
      >
        <input
          aria-label="Name of a new file or folder"
          placeholder="New file or folder"
          maxLength={500}
          value={newEntry}
          onChange={(event) => {
            setNewEntry(event.target.value);
          }}
        />
        <button type="submit" disabled={newEntry.trim() === ''}>
          File
        </button>
        <button
          type="button"
          disabled={newEntry.trim() === ''}
          onClick={() => {
            createEntry('folder');
          }}
        >
          Folder
        </button>
      </form>
    </section>
  );
}
