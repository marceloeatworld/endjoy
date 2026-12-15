import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';

import { AccountAgentSchema } from '../shared/protocol.ts';
import type { Account, AccountAgent, ClientMessage, ServerMessage } from '../shared/protocol.ts';
import { isRemoteClient } from './useDaemon.ts';

type Send = (message: ClientMessage) => void;

const AGENT_NAMES: Record<AccountAgent, string> = { claude: 'Claude Code', codex: 'Codex' };

// What to run in a terminal to sign in to an account. The agents sign in through
// a browser, so endjoy leaves that step to the user.
function signInCommand(account: Account): string {
  const dir = `'${account.dir.replaceAll("'", String.raw`'\''`)}'`;
  return account.agent === 'claude'
    ? `CLAUDE_CONFIG_DIR=${dir} claude auth login`
    : `CODEX_HOME=${dir} codex login`;
}

type SignIn = Extract<ServerMessage, { type: 'account.signin' }>;

// Signing in to an account from here: endjoy runs the agent's sign-in and
// shows the page to open, a code to type there, or a field for the code the
// page gives back.
function SignInBox(props: { account: Account; signIn: SignIn | undefined; send: Send }) {
  const { account, signIn, send } = props;
  const [code, setCode] = useState('');
  const start = (
    <button
      type="button"
      onClick={() => {
        setCode('');
        send({ type: 'account.signin', accountId: account.id });
      }}
    >
      {signIn?.state === 'failed' ? 'Try again' : 'Sign in'}
    </button>
  );
  if (signIn === undefined || signIn.state === 'done') {
    return (
      <span className="signIn">
        {signIn?.state === 'done' && <span className="hint">Signed in. </span>}
        {start}
      </span>
    );
  }
  if (signIn.state === 'failed') {
    return (
      <span className="signIn">
        <span className="error">{signIn.message ?? 'The sign-in did not finish.'}</span> {start}
      </span>
    );
  }
  return (
    <span className="signIn">
      {signIn.url === undefined ? (
        <span className="hint">Starting the sign-in...</span>
      ) : (
        <a href={signIn.url} target="_blank" rel="noreferrer">
          Open the sign-in page
        </a>
      )}
      {signIn.code !== undefined && (
        <span>
          Then enter this code there: <code>{signIn.code}</code>
        </span>
      )}
      {account.agent === 'codex' && signIn.code === undefined && signIn.url !== undefined && (
        <span className="hint">Sign in with a browser on this computer; endjoy hears back by itself.</span>
      )}
      {signIn.message !== undefined && <span className="error">{signIn.message}</span>}
      {signIn.wantsCode === true && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (code.trim() !== '') {
              send({ type: 'account.signin.code', accountId: account.id, code });
            }
          }}
        >
          <input
            aria-label={`Code for ${account.label}`}
            placeholder="If the page shows a code after you sign in, paste it here"
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
            }}
          />
          <button type="submit" disabled={code.trim() === ''}>
            Send code
          </button>
        </form>
      )}
      <button
        type="button"
        className="quiet"
        onClick={() => {
          send({ type: 'account.signin.cancel', accountId: account.id });
        }}
      >
        Cancel
      </button>
    </span>
  );
}

// Saved accounts of the agents that can run on more than one. Each is a config
// folder of its own; a project picks which one each agent uses.
export function AccountsPanel(props: {
  accounts: Array<Account>;
  signIns: Record<string, SignIn>;
  signedIn: Record<string, boolean>;
  onClose: () => void;
  send: Send;
}) {
  const { send } = props;
  const accountIds = props.accounts.map((account) => account.id).join(' ');

  // Each saved account's sign-in is asked from its agent when the panel opens
  // and when the list changes.
  useEffect(() => {
    send({ type: 'accounts.status' });
  }, [accountIds, send]);
  const [agent, setAgent] = useState<AccountAgent>('claude');
  const [label, setLabel] = useState('');
  const [path, setPath] = useState('');
  // An API key account instead of a sign-in (Claude Code only).
  const [withKey, setWithKey] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [key, setKey] = useState('');
  const [model, setModel] = useState('');
  const keyed = withKey && agent === 'claude';
  const ready = label.trim() !== '' && (!keyed || (baseUrl.trim() !== '' && key.trim() !== ''));

  function add(event: FormEvent) {
    event.preventDefault();
    if (!ready) {
      return;
    }
    send({
      type: 'account.add',
      agent,
      label,
      path: keyed || path.trim() === '' ? undefined : path.trim(),
      api: keyed ? { baseUrl, key, model: model.trim() === '' ? undefined : model } : undefined,
    });
    setLabel('');
    setPath('');
    setKey('');
  }

  return (
    <section className="conversation">
      <header>
        <h2>Accounts</h2>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      <div className="form">
        <p>
          Each agent uses the sign-in of your terminal unless a project picks a saved account. A saved account is a
          config folder of its own, with its own sign-in and its own sessions. A conversation stays on the account it
          started on.
        </p>
        {AccountAgentSchema.options.map((id) => {
          const saved = props.accounts.filter((account) => account.agent === id);
          return (
            <div key={id}>
              <h2>{AGENT_NAMES[id]}</h2>
              {saved.length === 0 && <p className="empty">No saved account.</p>}
              <ul>
                {saved.map((account) => (
                  <li key={account.id}>
                    <span className="row">
                      <strong>{account.label}</strong>{' '}
                      {account.api === undefined ? (
                        <>
                          <span className="badge">
                            {props.signedIn[account.id] === undefined
                              ? 'Checking'
                              : props.signedIn[account.id] === true
                                ? 'Signed in'
                                : 'Not signed in'}
                          </span>
                          <code>{account.dir}</code>
                          <SignInBox account={account} signIn={props.signIns[account.id]} send={send} />
                          <span className="hint">
                            Or in a terminal: <code>{signInCommand(account)}</code>
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="badge">API key</span>
                          <span className="hint">
                            {`${account.api.baseUrl}${account.api.model === undefined ? '' : ` · ${account.api.model}`}. Billed by the provider for each use; a conversation never moves here by itself at a usage limit.`}
                          </span>
                        </>
                      )}
                    </span>
                    <button
                      type="button"
                      className="quiet"
                      title="Forgets the account. Its folder stays on disk."
                      onClick={() => {
                        send({ type: 'account.remove', accountId: account.id });
                      }}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
        <h2>Add an account</h2>
        <form className="accountForm" onSubmit={add}>
          <select
            aria-label="Agent"
            value={agent}
            onChange={(event) => {
              setAgent(AccountAgentSchema.parse(event.target.value));
            }}
          >
            {AccountAgentSchema.options.map((id) => (
              <option key={id} value={id}>
                {AGENT_NAMES[id]}
              </option>
            ))}
          </select>
          <input
            aria-label="Name"
            placeholder="Name, such as Work"
            maxLength={60}
            value={label}
            onChange={(event) => {
              setLabel(event.target.value);
            }}
          />
          {agent === 'claude' && !isRemoteClient && (
            <label>
              <input
                type="checkbox"
                checked={withKey}
                onChange={(event) => {
                  setWithKey(event.target.checked);
                }}
              />{' '}
              With an API key, from a provider that speaks the Anthropic API
            </label>
          )}
          {keyed ? (
            <>
              <button
                type="button"
                className="quiet"
                title="Fills in DeepSeek's address and model for Claude Code."
                onClick={() => {
                  setBaseUrl('https://api.deepseek.com/anthropic');
                  setModel('deepseek-flash[1m]');
                  if (label.trim() === '') {
                    setLabel('DeepSeek');
                  }
                }}
              >
                Fill in DeepSeek
              </button>
              <input
                aria-label="Provider address"
                placeholder="Provider address, such as https://api.deepseek.com/anthropic"
                value={baseUrl}
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                }}
              />
              <input
                aria-label="API key"
                type="password"
                autoComplete="off"
                placeholder="API key (kept in a file only you can read; not shown again)"
                value={key}
                onChange={(event) => {
                  setKey(event.target.value);
                }}
              />
              <input
                aria-label="Model"
                placeholder="Model, such as deepseek-flash[1m] (empty: the provider's own choice)"
                value={model}
                onChange={(event) => {
                  setModel(event.target.value);
                }}
              />
            </>
          ) : (
            <input
              aria-label="Existing folder"
              placeholder="Existing config folder, such as /home/you/.claude-personal (leave empty for a new one)"
              value={path}
              onChange={(event) => {
                setPath(event.target.value);
              }}
            />
          )}
          <button type="submit" disabled={!ready}>
            Add
          </button>
        </form>
      </div>
    </section>
  );
}
