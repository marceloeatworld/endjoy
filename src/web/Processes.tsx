import { useEffect, useRef, useState } from 'react';

import type { ClientMessage, ProcessInfo, ProcessOutput } from '../shared/protocol.ts';
import { isRemoteClient } from './useDaemon.ts';

type Send = (message: ClientMessage) => void;

// The processes agents left running in a project, with where each one listens.
export function ProcessList(props: {
  projectId: string;
  processes: Array<ProcessInfo> | undefined;
  onPreview: (address: string) => void;
  onOutput: (processId: string) => void;
  send: Send;
}) {
  const { projectId, send } = props;

  useEffect(() => {
    send({ type: 'processes.list', projectId });
  }, [projectId, send]);

  return (
    <section>
      <button
        type="button"
        className="quiet"
        onClick={() => {
          send({ type: 'processes.list', projectId });
        }}
      >
        Refresh
      </button>
      {(props.processes ?? []).length === 0 && (
        <p className="empty">Nothing is running. Agents list here what they start in the background.</p>
      )}
      <ul className="processes">
        {(props.processes ?? []).map((entry) => (
          <li key={entry.id}>
            <code title={entry.command}>{entry.command}</code>
            <span className={entry.alive ? 'badge working' : 'badge failed'}>
              {entry.alive ? `Running · PID ${entry.pid}` : 'Ended'}
            </span>
            <div className="actions">
              {entry.addresses.map((address) => (
                <button
                  key={address}
                  type="button"
                  onClick={() => {
                    props.onPreview(address);
                  }}
                >
                  {address.replace('http://', '')}
                </button>
              ))}
              <button
                type="button"
                disabled={entry.log === undefined}
                title={
                  entry.log === undefined
                    ? 'Its output does not go to a file, so endjoy cannot show it. Ask the agent to start it with output sent to a log file.'
                    : entry.log
                }
                onClick={() => {
                  props.onOutput(entry.id);
                }}
              >
                Output
              </button>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  send({ type: 'process.stop', projectId, processId: entry.id });
                }}
              >
                {entry.alive ? 'Stop' : 'Remove'}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

const OUTPUT_REFRESH_MS = 2000;

// The end of a process's output, read again every two seconds while open.
export function OutputView(props: {
  projectId: string;
  processId: string;
  command: string;
  output: ProcessOutput | undefined;
  onClose: () => void;
  send: Send;
}) {
  const { projectId, processId, send } = props;
  const endRef = useRef<HTMLSpanElement>(null);
  const output = props.output?.processId === processId ? props.output : undefined;

  useEffect(() => {
    const ask = () => {
      send({ type: 'process.output', projectId, processId });
    };
    ask();
    const timer = setInterval(ask, OUTPUT_REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  }, [projectId, processId, send]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [output?.text]);

  return (
    <section className="conversation">
      <header>
        <h2 title={props.command}>{props.command}</h2>
        <span className="badge" title={output?.path}>
          {output ? `${output.truncated ? 'Last 64 KB of ' : ''}${output.path}` : 'Loading'}
        </span>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      <pre className="diff">
        {output?.text === '' ? 'No output yet.' : output?.text}
        <span ref={endRef} />
      </pre>
    </section>
  );
}

// Where this device opens an address of the daemon's computer: the address
// itself there, or on another device the preview the daemon opens for it.
// Undefined until that preview is open.
export function useDeviceAddress(
  projectId: string,
  address: string | undefined,
  opened: { port: number; key: string } | undefined,
  send: Send,
): string | undefined {
  useEffect(() => {
    if (isRemoteClient && address !== undefined) {
      send({ type: 'preview.open', projectId, address });
    }
  }, [projectId, address, send]);
  if (!isRemoteClient || address === undefined) {
    return address;
  }
  return opened === undefined
    ? undefined
    : `${location.protocol}//${location.hostname}:${String(opened.port)}/?endjoy_preview=${opened.key}`;
}

// A site running on this computer, shown beside the app. On another device
// it is shown through a preview the daemon opens for it on its own address.
export function Preview(props: {
  projectId: string;
  address: string;
  opened: { port: number; key: string } | undefined;
  onClose: () => void;
  send: Send;
}) {
  const { projectId, address, opened, onClose, send } = props;
  // Changing the key reloads the frame.
  const [reloads, setReloads] = useState(0);
  const shown = useDeviceAddress(projectId, address, opened, send);
  return (
    <section className="conversation">
      <header>
        <h2>{address}</h2>
        <button
          type="button"
          onClick={() => {
            setReloads(reloads + 1);
          }}
        >
          Reload
        </button>
        {shown !== undefined && (
          <a href={shown} target="_blank" rel="noreferrer">
            Open in browser
          </a>
        )}
        <button type="button" onClick={onClose}>
          Close
        </button>
      </header>
      {shown === undefined ? (
        <p className="empty">Opening the preview through the computer endjoy runs on...</p>
      ) : (
        <iframe key={reloads} className="preview" title={`Preview of ${address}`} src={shown} />
      )}
    </section>
  );
}
