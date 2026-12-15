// The foot of the conversation list while past Claude Code or Codex
// conversations of the project are waiting to be imported, and the chooser.

import { useState } from 'react';

import type { ClientMessage, PastConversation } from '../shared/protocol.ts';

type Send = (message: ClientMessage) => void;

const AGENT_NAMES = new Map([
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
]);

function conversations(count: number): string {
  return count === 1 ? '1 conversation' : `${count} conversations`;
}

// Set once the chooser was shown by itself for a project, so it opens itself only once.
function offeredKey(projectId: string): string {
  return `endjoy.importOffered.${projectId}`;
}

// The sessions found when the user hid the entry; it comes back only for new ones.
function hiddenKey(projectId: string): string {
  return `endjoy.importHidden.${projectId}`;
}

function readHidden(projectId: string): ReadonlySet<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(hiddenKey(projectId)) ?? '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((each) => typeof each === 'string') : []);
  } catch {
    return new Set();
  }
}

export function ImportPast(props: {
  projectId: string;
  imports: { found: Array<PastConversation>; imported?: number | undefined } | undefined;
  // Opened from Import conversations... in Settings: show the chooser even when
  // the foot entry is hidden or nothing is found.
  asked: boolean;
  send: Send;
}) {
  const { projectId, send } = props;
  const found = props.imports?.found ?? [];
  // Unset until the user opens or closes the chooser: it then opens by itself
  // once per project, the first time there is something to import.
  const [choosing, setChoosing] = useState<boolean | undefined>(props.asked ? true : undefined);
  const [offered] = useState(() => localStorage.getItem(offeredKey(projectId)) !== null);
  const open = choosing ?? (!offered && found.length > 0);
  function close() {
    localStorage.setItem(offeredKey(projectId), 'yes');
    setChoosing(false);
  }
  // Unset means every conversation found.
  const [ticked, setPicked] = useState<ReadonlySet<string> | undefined>();
  const picked = ticked ?? new Set(found.map((past) => past.sessionId));
  const [completed, setCompleted] = useState(true);
  const [importing, setImporting] = useState(false);
  const [hidden, setHidden] = useState(() => readHidden(projectId));

  if (importing && props.imports?.imported !== undefined) {
    return (
      <div className="importPast">
        <p>
          <strong>Import finished.</strong> {conversations(props.imports.imported)} imported.
        </p>
        <button
          type="button"
          onClick={() => {
            setImporting(false);
            close();
          }}
        >
          Done
        </button>
      </div>
    );
  }
  if (importing) {
    return <p className="hint importPast">Importing...</p>;
  }
  if (found.length === 0) {
    if (!open) {
      return null;
    }
    return (
      <div className="importPast">
        <p className="hint">
          {props.imports === undefined
            ? 'Looking for earlier Claude Code and Codex conversations of this project...'
            : 'No Claude Code or Codex conversations of this project are left to import.'}
        </p>
        <button type="button" onClick={close}>
          Done
        </button>
      </div>
    );
  }
  if (!open) {
    if (found.every((past) => hidden.has(past.sessionId))) {
      return null;
    }
    return (
      <div className="importPast row">
        <button
          type="button"
          className="quiet"
          onClick={() => {
            setPicked(undefined);
            setChoosing(true);
          }}
        >
          Import conversations ({found.length})
        </button>
        <button
          type="button"
          className="quiet"
          aria-label="Hide"
          title="Hide until new conversations are found"
          onClick={() => {
            const ids = found.map((past) => past.sessionId);
            localStorage.setItem(hiddenKey(projectId), JSON.stringify(ids));
            setHidden(new Set(ids));
          }}
        >
          ×
        </button>
      </div>
    );
  }
  const counts = [...AGENT_NAMES].flatMap(([agent, name]) => {
    const count = found.filter((past) => past.agent === agent).length;
    return count === 0 ? [] : [`${count} from ${name}`];
  });
  return (
    <div className="importPast">
      <h3>Earlier conversations found</h3>
      <p className="hint">
        {counts.join(', ')}. Only the messages are imported; nothing runs. Your next message in one starts a new session
        that is told the earlier messages.
      </p>
      <label>
        <input
          type="checkbox"
          checked={picked.size === found.length}
          onChange={(event) => {
            setPicked(new Set(event.target.checked ? found.map((past) => past.sessionId) : []));
          }}
        />{' '}
        All
      </label>
      <ul>
        {found.map((past) => (
          <li key={past.sessionId}>
            <label>
              <input
                type="checkbox"
                checked={picked.has(past.sessionId)}
                onChange={() => {
                  const next = new Set(picked);
                  if (!next.delete(past.sessionId)) {
                    next.add(past.sessionId);
                  }
                  setPicked(next);
                }}
              />{' '}
              {past.title}{' '}
              <span className="hint">
                {AGENT_NAMES.get(past.agent)}, {past.messages} messages, {new Date(past.updatedAt).toLocaleDateString()}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <label>
        <input
          type="checkbox"
          checked={completed}
          onChange={(event) => {
            setCompleted(event.target.checked);
          }}
        />{' '}
        Mark as completed
      </label>
      <div className="row">
        <button
          type="button"
          disabled={picked.size === 0}
          onClick={() => {
            setImporting(true);
            send({ type: 'imports.run', projectId, sessionIds: [...picked], completed });
          }}
        >
          Import {conversations(picked.size)}
        </button>
        <button type="button" className="quiet" onClick={close}>
          Not now
        </button>
      </div>
    </div>
  );
}
