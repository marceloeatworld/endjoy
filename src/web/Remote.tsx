import { useEffect, useState } from 'react';

import type { Access, ClientMessage, RemoteAccess } from '../shared/protocol.ts';
import { pairThisDevice } from './useDaemon.ts';

type Send = (message: ClientMessage) => void;

// Shown on the daemon's own computer: where other devices connect, the code to
// pair one, and the devices already paired.
const LEVELS: Array<Access> = ['full', 'limited', 'view'];
export const LEVEL_NAMES: Record<Access, string> = { full: 'Full access', limited: 'Limited', view: 'View only' };
const LEVEL_HINTS: Record<Access, string> = {
  full: 'Everything works from this device, agent approvals and tools included.',
  limited: 'Chats, files and workflows work; agent approvals, permission modes and tools stay on this computer.',
  view: 'Reads conversations, files and workflows; changes nothing.',
};

export function RemotePanel(props: { remote: RemoteAccess | undefined; onClose: () => void; send: Send }) {
  const { remote, send } = props;

  useEffect(() => {
    send({ type: 'remote.read' });
  }, [send]);

  return (
    <section className="conversation">
      <header>
        <h2>Devices</h2>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      <div className="form">
        {remote?.addresses.length === 0 && (
          <p>
            Remote access is off. This computer is the only one that can connect. To allow other devices, start the
            daemon with <code>ENDJOY_BIND</code> set to the address of a network you trust, such as your
            Tailscale address. Traffic is not encrypted by endjoy, so do not use an open network.
          </p>
        )}
        {remote && remote.addresses.length > 0 && (
          <>
            <p>On the other device, open one of these addresses in a browser:</p>
            {remote.addresses.map((address) => (
              <code key={address}>{address}</code>
            ))}
            {remote.pairing ? (
              <p className="code">
                {remote.pairing.code}
                <span className="badge">
                  {' '}
                  Type this code on the other device. It works once, until{' '}
                  {new Date(remote.pairing.expiresAt).toLocaleTimeString()}.
                </span>
              </p>
            ) : (
              <button
                type="button"
                onClick={() => {
                  send({ type: 'remote.pair' });
                }}
              >
                Pair a device
              </button>
            )}
          </>
        )}
        <h2>Paired devices</h2>
        {remote?.devices.length === 0 && <p className="empty">None.</p>}
        <ul>
          {(remote?.devices ?? []).map((device) => (
            <li key={device.id}>
              <span className="row">
                <strong>{device.name}</strong>
                <span className="badge">
                  Paired {new Date(device.pairedAt).toLocaleDateString()}
                  {device.lastSeenAt ? ` · last seen ${new Date(device.lastSeenAt).toLocaleString()}` : ''}
                </span>
              </span>
              <select
                className="levelPick"
                aria-label={`Access of ${device.name}`}
                title={LEVEL_HINTS[device.access]}
                value={device.access}
                onChange={(event) => {
                  const access = LEVELS.find((level) => level === event.target.value);
                  if (access !== undefined) {
                    send({ type: 'remote.access', deviceId: device.id, access });
                  }
                }}
              >
                {LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {LEVEL_NAMES[level]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  send({ type: 'remote.remove', deviceId: device.id });
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// Shown on another device until it is paired.
export function PairScreen() {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');

  return (
    <main className="pair">
      <h1>endjoy</h1>
      <p>
        This device is not paired with the computer, or was removed. On the computer, open Devices, choose Pair a
        device, and type the code here.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          pairThisDevice(code, name).then(setError, () => {
            setError('Could not reach the computer.');
          });
        }}
      >
        <input
          aria-label="Pairing code"
          placeholder="Code"
          autoCapitalize="characters"
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
          }}
        />
        <input
          aria-label="Name of this device"
          placeholder="Name of this device"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        <button type="submit" disabled={code.trim() === ''}>
          Pair
        </button>
      </form>
      {error !== '' && <p className="error">{error}</p>}
    </main>
  );
}
