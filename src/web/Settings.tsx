import { useEffect, useEffectEvent, useState } from 'react';

import { MAX_AGENTS_AT_ONCE, QUIET_FOREVER, SECRET_NAME } from '../shared/protocol.ts';
import type { AgentInfo, ClientMessage, Preset, Project, SecretInfo, Settings } from '../shared/protocol.ts';
import { APPEARANCES, appearanceName, chooseAppearance, readAppearance } from './appearance.ts';
import { findSecret } from './secretPaste.ts';
import {
  bindingProblem,
  BROWSER_NOTE,
  describeKeys,
  isModifierOnly,
  keysOfEvent,
  keysTakenBy,
  readBindings,
  REBINDABLE,
  saveBindings,
  setRecording,
  shortcutGroups,
} from './shortcuts.ts';
import type { Bindings, RebindableId } from './shortcuts.ts';
import {
  isQuiet,
  NOTICE_NAMES,
  NOTICES,
  noticeOn,
  notificationsSupported,
  playSound,
  setNotice,
  setSound,
  SOUND_NAMES,
  soundChoice,
  SOUNDS,
  voiceSupported,
} from './notifications.ts';

type Send = (message: ClientMessage) => void;

const CHOICES = Array.from({ length: MAX_AGENTS_AT_ONCE + 1 }, (_, index) => index);

// What a preset picks, in words.
export function describePreset(preset: Preset, agents: Array<AgentInfo>): string {
  const agent = agents.find((candidate) => candidate.id === preset.agent)?.name ?? preset.agent;
  const { model, effort, mode, speed } = preset.settings;
  return [
    agent,
    `model ${model ?? 'default'}`,
    `effort ${effort ?? 'default'}`,
    `permissions ${mode ?? 'default'}`,
    `speed ${speed ?? 'standard'}`,
  ].join(' · ');
}

// App-wide settings.
export function SettingsPanel(props: {
  settings: Settings | undefined;
  agents: Array<AgentInfo>;
  // The open project's secrets, on the computer endjoy runs on only.
  secrets:
    | {
        project: Project;
        list: Array<SecretInfo>;
        revealed: { projectId: string; name: string; value: string } | undefined;
      }
    | undefined;
  onClose: () => void;
  // Opens the chooser of past conversations of the open project, on the computer only.
  onImport: (() => void) | undefined;
  send: Send;
}) {
  const presets = props.settings?.presets ?? [];
  const [appearance, setAppearance] = useState(readAppearance);
  return (
    <section className="conversation">
      <header>
        <h2>Settings</h2>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      <div className="form">
        <label>
          Appearance{' '}
          <select
            aria-label="Appearance"
            value={appearance}
            onChange={(event) => {
              const chosen = APPEARANCES.find((each) => each === event.target.value);
              if (chosen !== undefined) {
                chooseAppearance(chosen);
                setAppearance(chosen);
              }
            }}
          >
            {APPEARANCES.map((each) => (
              <option key={each} value={each}>
                {appearanceName(each)}
              </option>
            ))}
          </select>
        </label>
        <p className="empty">{`System follows this device's light or dark setting. Saved on this device only.`}</p>
        <Notifications />
        <label>
          Agents at once{' '}
          <select
            aria-label="Agents at once"
            value={props.settings?.agentsAtOnce ?? 0}
            onChange={(event) => {
              props.send({ type: 'settings.update', agentsAtOnce: Number(event.target.value) });
            }}
          >
            {CHOICES.map((count) => (
              <option key={count} value={count}>
                {count === 0 ? 'No limit' : count}
              </option>
            ))}
          </select>
        </label>
        <p className="empty">
          How many conversations, across all projects, may have an agent working at the same time. Others wait as
          Waiting, first come first served, and each can start at once with Start now.
        </p>
        <h3>Presets</h3>
        {presets.length === 0 ? (
          <p className="empty">
            No presets yet. Pick an agent, model, effort and permissions above a message box, then Save as preset.
          </p>
        ) : (
          <ul className="presetList">
            {presets.map((preset) => (
              <li key={preset.id}>
                <strong>{preset.name}</strong> <span className="hint">{describePreset(preset, props.agents)}</span>{' '}
                <button
                  type="button"
                  onClick={() => {
                    props.send({ type: 'preset.remove', presetId: preset.id });
                  }}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {props.secrets !== undefined && (
          <Secrets
            project={props.secrets.project}
            list={props.secrets.list}
            revealed={props.secrets.revealed}
            send={props.send}
          />
        )}
        {props.onImport !== undefined && (
          <>
            <h3>Past conversations</h3>
            <p className="hint">
              Conversations Claude Code or Codex had in this project before endjoy, for you to continue here.
            </p>
            <button type="button" onClick={props.onImport}>
              Import conversations...
            </button>
          </>
        )}
        <KeyboardShortcuts />
      </div>
    </section>
  );
}

// The bindings with this shortcut on these keys; its own keys drop the entry.
function assign(from: Bindings, id: RebindableId, keys: string | null): Bindings {
  const next = { ...from };
  if (keys === REBINDABLE[id].keys) {
    delete next[id];
  } else {
    next[id] = keys;
  }
  return next;
}

// The keys that work in endjoy, with a search over action, group and keys.
// Selecting the keys of a changeable shortcut records new ones.
function KeyboardShortcuts() {
  const [query, setQuery] = useState('');
  const [bindings, setBindings] = useState(readBindings);
  const [recordingId, setRecordingId] = useState<RebindableId | undefined>();
  const [problem, setProblem] = useState<{ id: RebindableId; text: string } | undefined>();
  // Keys another changeable shortcut has, waiting for Use it here or Cancel.
  const [conflict, setConflict] = useState<{ id: RebindableId; keys: string; taker: RebindableId } | undefined>();

  function store(next: Bindings) {
    saveBindings(next);
    setBindings(next);
  }

  const onRecordKey = useEffectEvent((event: KeyboardEvent) => {
    if (recordingId === undefined) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (isModifierOnly(event)) {
      return;
    }
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (plain && event.key === 'Escape') {
      setRecordingId(undefined);
      return;
    }
    if (plain && (event.key === 'Delete' || event.key === 'Backspace')) {
      store(assign(bindings, recordingId, null));
      setRecordingId(undefined);
      return;
    }
    const keys = keysOfEvent(event);
    const wrong = bindingProblem(keys);
    if (wrong !== undefined) {
      setProblem({ id: recordingId, text: wrong });
      return;
    }
    const taken = keysTakenBy(bindings, keys, recordingId);
    if (taken !== undefined && 'fixed' in taken) {
      setProblem({ id: recordingId, text: `${describeKeys(keys)} already does ${taken.fixed}, which can't be changed.` });
      return;
    }
    setRecordingId(undefined);
    if (taken === undefined) {
      store(assign(bindings, recordingId, keys));
    } else {
      setConflict({ id: recordingId, keys, taker: taken.id });
    }
  });
  useEffect(() => {
    if (recordingId === undefined) {
      return;
    }
    setRecording(true);
    window.addEventListener('keydown', onRecordKey, true);
    return () => {
      setRecording(false);
      window.removeEventListener('keydown', onRecordKey, true);
    };
  }, [recordingId]);

  const words = query.toLowerCase().split(/\s+/u).filter((word) => word !== '');
  const groups = shortcutGroups(bindings)
    .map((group) => ({
      name: group.name,
      rows: group.rows.filter((row) => {
        const text = `${group.name} ${row.action} ${row.keys}`.toLowerCase();
        return words.every((word) => text.includes(word));
      }),
    }))
    .filter((group) => group.rows.length > 0);
  return (
    <>
      <h3 id="keyboard-shortcuts">Keyboard shortcuts</h3>
      <input
        type="search"
        aria-label="Search shortcuts"
        placeholder="Search shortcuts"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
        }}
      />
      {groups.length === 0 && <p className="empty">No shortcut matches.</p>}
      {groups.map((group) => (
        <div key={group.name}>
          <h4>{group.name}</h4>
          <dl className="shortcutList">
            {group.rows.map((row) => {
              const { id } = row;
              return (
                <div key={row.action}>
                  <dt>
                    {row.action}
                    {id !== undefined && problem?.id === id && <span className="hint error">{problem.text}</span>}
                    {id !== undefined && conflict?.id === id && (
                      <span className="hint">
                        {`${describeKeys(conflict.keys)} is the shortcut of ${REBINDABLE[conflict.taker].name}.`}{' '}
                        <button
                          type="button"
                          onClick={() => {
                            store(assign(assign(bindings, conflict.taker, null), id, conflict.keys));
                            setConflict(undefined);
                          }}
                        >
                          Use it here
                        </button>{' '}
                        <button
                          type="button"
                          onClick={() => {
                            setConflict(undefined);
                          }}
                        >
                          Cancel
                        </button>
                      </span>
                    )}
                  </dt>
                  <dd>
                    {id === undefined ? (
                      <kbd title="Can't be changed">{row.keys}</kbd>
                    ) : (
                      <>
                        {bindings[id] !== undefined && (
                          <button
                            type="button"
                            className="quiet"
                            aria-label={`Restore ${REBINDABLE[id].name}`}
                            title={`Back to ${describeKeys(REBINDABLE[id].keys)}`}
                            onClick={() => {
                              store(assign(bindings, id, REBINDABLE[id].keys));
                            }}
                          >
                            ↺
                          </button>
                        )}{' '}
                        <button
                          type="button"
                          className={recordingId === id ? 'recording' : ''}
                          title="Select, then press the new keys. Esc cancels; Delete clears."
                          onClick={() => {
                            setProblem(undefined);
                            setConflict(undefined);
                            setRecordingId(recordingId === id ? undefined : id);
                          }}
                        >
                          <kbd>{recordingId === id ? 'Type shortcut' : row.keys}</kbd>
                        </button>
                      </>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        </div>
      ))}
      <button
        type="button"
        onClick={() => {
          store({});
          setProblem(undefined);
          setConflict(undefined);
        }}
      >
        Restore defaults
      </button>
      <p className="empty">{`${BROWSER_NOTE} They do not work while a dialog is open. Changed keys are saved on this device only.`}</p>
    </>
  );
}

// Which system notifications this device shows, and the browser's permission.
function Notifications() {
  const supported = notificationsSupported();
  const [permission, setPermission] = useState(supported ? Notification.permission : 'denied');
  const [on, setOn] = useState(() => Object.fromEntries(NOTICES.map((notice) => [notice, noticeOn(notice)])));
  const [sound, setSoundShown] = useState(soundChoice);
  return (
    <>
      <h3>Notifications</h3>
      <label>
        Sound{' '}
        <select
          aria-label="Sound"
          value={sound}
          onChange={(event) => {
            const chosen = SOUNDS.find((each) => each === event.target.value);
            if (chosen !== undefined) {
              setSound(chosen);
              setSoundShown(chosen);
            }
          }}
        >
          {SOUNDS.map((each) => (
            <option key={each} value={each} disabled={each === 'voice' && !voiceSupported()}>
              {SOUND_NAMES[each]}
            </option>
          ))}
        </select>{' '}
        {sound !== 'off' && (
          <button
            type="button"
            className="quiet"
            onClick={() => {
              playSound(sound, 'message', 'Your conversation');
            }}
          >
            Try it
          </button>
        )}
      </label>
      {NOTICES.map((notice) => (
        <label key={notice}>
          <input
            type="checkbox"
            checked={on[notice] ?? true}
            onChange={(event) => {
              setNotice(notice, event.target.checked);
              setOn((previous) => ({ ...previous, [notice]: event.target.checked }));
            }}
          />{' '}
          {NOTICE_NAMES[notice]}
        </label>
      ))}
      {!supported && <p className="empty">This browser does not show notifications; sounds still play.</p>}
      {supported && permission === 'default' && (
        <button
          type="button"
          onClick={() => {
            void Notification.requestPermission().then(setPermission);
          }}
        >
          Allow notifications
        </button>
      )}
      <p className="empty">
        {supported && permission === 'denied'
          ? 'Notifications are blocked for endjoy in this browser; allow them in its site settings.'
          : 'Notifications show while endjoy is not in front, and selecting one opens the conversation. The sound plays unless you are looking at that conversation; Voice says its title. The two choices above pick which events do either. Do not disturb, at the top, pauses both on every device. These choices are saved on this device only.'}
      </p>
    </>
  );
}

const QUIET_CHOICES = [
  { value: '30', label: 'For 30 minutes' },
  { value: '60', label: 'For 1 hour' },
  { value: 'tomorrow', label: 'Until tomorrow' },
  { value: QUIET_FOREVER, label: 'Until turned off' },
] as const;

// The end of a Do not disturb choice, as stored.
function quietEnd(choice: string): string {
  if (choice === QUIET_FOREVER) {
    return QUIET_FOREVER;
  }
  if (choice === 'tomorrow') {
    const morning = new Date();
    morning.setDate(morning.getDate() + 1);
    morning.setHours(8, 0, 0, 0);
    return morning.toISOString();
  }
  return new Date(Date.now() + Number(choice) * 60_000).toISOString();
}

// Do not disturb, in the header: pauses chimes and notifications on every
// device. The daemon keeps when it ends.
export function QuietMenu(props: { until: string | undefined; send: Send }) {
  // Redraw now and then, so a timed pause shows its end once it passes.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      setTick((tick) => tick + 1);
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const until = isQuiet(props.until) ? props.until : undefined;
  const label =
    until === undefined
      ? 'Do not disturb'
      : until === QUIET_FOREVER
        ? 'Quiet until turned off'
        : `Quiet until ${new Date(until).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`;
  return (
    <select
      className={until === undefined ? 'quietMenu' : 'quietMenu on'}
      aria-label="Do not disturb"
      title="Pauses chimes and notifications on every device."
      value=""
      onChange={(event) => {
        props.send({ type: 'quiet.set', until: event.target.value === 'off' ? null : quietEnd(event.target.value) });
      }}
    >
      <option value="" disabled>
        {label}
      </option>
      {until !== undefined && <option value="off">Turn off</option>}
      {QUIET_CHOICES.map((choice) => (
        <option key={choice.value} value={choice.value}>
          {choice.label}
        </option>
      ))}
    </select>
  );
}

function when(iso: string): string {
  return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

// The open project's secrets: names with when added and last used. Selecting
// one shows its value until selected again; values never leave this computer.
function Secrets(props: {
  project: Project;
  list: Array<SecretInfo>;
  revealed: { projectId: string; name: string; value: string } | undefined;
  send: Send;
}) {
  const { project, send } = props;
  const [shown, setShown] = useState<string | undefined>();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [replacing, setReplacing] = useState<string | undefined>();
  const [replacement, setReplacement] = useState('');
  const exists = props.list.some((secret) => secret.name === name);
  const nameOk = SECRET_NAME.test(name);
  return (
    <>
      <h3>{`Secrets of ${project.name}`}</h3>
      <p className="empty">
        Tokens, keys and passwords the agents use without seeing them: they run commands with each secret as an
        environment variable, and the output comes back with the value replaced by [NAME]. Kept on this computer only.
        A command can still leak a value, by writing it to a file or sending it somewhere.
      </p>
      {props.list.length === 0 && <p className="empty">No secrets yet.</p>}
      <ul className="presetList">
        {props.list.map((secret) => {
          const open = shown === secret.name;
          const value = open && props.revealed?.projectId === project.id && props.revealed.name === secret.name ? props.revealed.value : undefined;
          return (
            <li key={secret.name}>
              <button
                type="button"
                className="quiet"
                aria-expanded={open}
                onClick={() => {
                  setReplacing(undefined);
                  if (open) {
                    setShown(undefined);
                  } else {
                    setShown(secret.name);
                    send({ type: 'secret.reveal', projectId: project.id, name: secret.name });
                  }
                }}
              >
                <code>{secret.name}</code>
              </button>{' '}
              <span className="hint">
                {secret.usedAt === undefined ? `Added ${when(secret.addedAt)}` : `Last used ${when(secret.usedAt)}`}
              </span>
              {open && (
                <div className="secretValue">
                  <code>{value ?? '...'}</code>
                  <button
                    type="button"
                    disabled={value === undefined}
                    onClick={() => {
                      void navigator.clipboard.writeText(value ?? '');
                    }}
                  >
                    Copy
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setReplacing(secret.name);
                      setReplacement('');
                    }}
                  >
                    Replace...
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      send({ type: 'secret.remove', projectId: project.id, name: secret.name });
                      setShown(undefined);
                    }}
                  >
                    Remove
                  </button>
                </div>
              )}
              {replacing === secret.name && (
                <form
                  className="secretValue"
                  onSubmit={(event) => {
                    event.preventDefault();
                    send({ type: 'secret.add', projectId: project.id, name: secret.name, value: replacement, replace: true });
                    setReplacing(undefined);
                    setShown(undefined);
                  }}
                >
                  <input
                    type="password"
                    aria-label={`New value of ${secret.name}`}
                    placeholder="New value"
                    value={replacement}
                    onChange={(event) => {
                      setReplacement(event.target.value);
                    }}
                  />
                  <button type="submit" disabled={replacement.length < 4}>
                    Replace
                  </button>
                </form>
              )}
            </li>
          );
        })}
      </ul>
      <form
        className="secretValue"
        onSubmit={(event) => {
          event.preventDefault();
          send({ type: 'secret.add', projectId: project.id, name, value, replace: exists });
          setName('');
          setValue('');
        }}
      >
        <input
          aria-label="Secret name"
          placeholder="NAME"
          value={name}
          onChange={(event) => {
            setName(event.target.value.toUpperCase());
          }}
        />
        <input
          type="password"
          aria-label="Secret value"
          placeholder="Value"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
          onPaste={(event) => {
            // Pasting the value first fills in a name for it.
            const found = findSecret(event.clipboardData.getData('text/plain'));
            if (found !== undefined && name === '') {
              event.preventDefault();
              setName(found.name);
              setValue(found.value);
            }
          }}
        />
        <button type="submit" disabled={!nameOk || value.length < 4}>
          {exists ? 'Replace' : 'Add'}
        </button>
        {name !== '' && !nameOk && <span className="hint">Use capital letters, digits and underscores, such as GITHUB_TOKEN.</span>}
        {exists && <span className="hint">{`${name} exists; this replaces its value.`}</span>}
      </form>
    </>
  );
}
