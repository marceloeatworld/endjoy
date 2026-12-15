import { useEffect, useRef, useState } from 'react';

import type { ClientMessage, ServerMessage, ToolInfo } from '../shared/protocol.ts';
import { useDeviceAddress } from './Processes.tsx';
import { TOOL_IDEAS, TOOL_KINDS } from './toolIdeas.ts';
import type { ToolIdea } from './toolIdeas.ts';
import { daemonHttp } from './useDaemon.ts';

type Send = (message: ClientMessage) => void;

// While a tool is shown, it tells the daemon this often, so its server is not
// stopped as unseen.
const SEEN_EVERY_MS = 60_000;
const TOOLS_PATH = 'endjoy-tools';
// The output panel reads the server's output again this often.
const OUTPUT_EVERY_MS = 2000;

// Ideas for a first tool, put in the message box as they are.
const IDEAS = [
  'Make a tool that updates the coding agent command line tools installed on this computer, showing each one\'s version before and after.',
  'Make a tool that shows which folders of this project take the most space on disk.',
  'Make a tool that lists the TODO comments in this project, grouped by file, with a link to each.',
];

const STATE_NAMES: Record<ToolInfo['state'], string> = {
  page: 'Page',
  stopped: 'Stopped',
  starting: 'Starting',
  running: 'Running',
  failed: "Couldn't start",
  broken: "Can't open",
};

// The tools agents built in a project, from its endjoy-tools folder.
export function ToolList(props: {
  projectId: string;
  tools: Array<ToolInfo> | undefined;
  openSlug: string | undefined;
  onOpen: (slug: string) => void;
  // Opens a new conversation with this in the message box.
  onNewTool: (text: string) => void;
  onGallery: () => void;
  send: Send;
}) {
  const { projectId, send } = props;
  useEffect(() => {
    send({ type: 'tools.list', projectId });
  }, [projectId, send]);

  return (
    <section>
      <div className="toolbar">
        <button
          type="button"
          title="Start a conversation that asks an agent for a tool."
          onClick={() => {
            props.onNewTool('Make a tool that ');
          }}
        >
          New tool
        </button>
        <button type="button" title="Ideas for tools, ready to ask for." onClick={props.onGallery}>
          Gallery
        </button>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            send({ type: 'tools.list', projectId });
          }}
        >
          Refresh
        </button>
      </div>
      {props.tools?.length === 0 && (
        <>
          <p className="empty">
            No tools yet. A tool is a small app an agent builds for you in the endjoy-tools folder of the project. New
            tool asks for one; or start from an idea:
          </p>
          <ul className="toolIdeas">
            {IDEAS.map((idea) => (
              <li key={idea}>
                <button
                  type="button"
                  className="row"
                  onClick={() => {
                    props.onNewTool(idea);
                  }}
                >
                  {idea.replace('Make a tool that ', '').replace(/^./, (first) => first.toUpperCase())}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <ul className="tools">
        {(props.tools ?? []).map((tool) => (
          <li key={tool.slug} className={tool.slug === props.openSlug ? 'selected' : ''}>
            <button
              type="button"
              className="row"
              onClick={() => {
                props.onOpen(tool.slug);
              }}
            >
              <span className="toolKey" style={tool.color === undefined ? undefined : { background: tool.color }}>
                {tool.name.charAt(0).toUpperCase()}
              </span>
              <span>
                <strong>{tool.name}</strong>{' '}
                <span className={`toolState ${tool.state}`}>{STATE_NAMES[tool.state]}</span>
                <span className="hint">{tool.state === 'broken' ? tool.message : tool.description}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// A tool open beside the list: its bar with status, Reload and Stop, and the
// tool itself. Opening starts its server; while shown it stays running.
export function ToolView(props: {
  projectId: string;
  tool: ToolInfo;
  opened: { port: number; key: string } | undefined;
  output: Extract<ServerMessage, { type: 'tool.output' }> | undefined;
  // Opens a new conversation with this in the message box.
  onAsk: (text: string) => void;
  onClose: () => void;
  send: Send;
}) {
  const { projectId, tool, send } = props;
  const { slug } = tool;
  const [reloads, setReloads] = useState(0);
  const [showOutput, setShowOutput] = useState(false);
  const outputEnd = useRef<HTMLSpanElement>(null);
  const output =
    props.output?.projectId === projectId && props.output.slug === slug ? props.output.text : undefined;

  useEffect(() => {
    if (!showOutput) {
      return undefined;
    }
    send({ type: 'tool.output', projectId, slug });
    const timer = setInterval(() => {
      send({ type: 'tool.output', projectId, slug });
    }, OUTPUT_EVERY_MS);
    return () => {
      clearInterval(timer);
    };
  }, [showOutput, projectId, slug, send]);

  useEffect(() => {
    outputEnd.current?.scrollIntoView({ block: 'end' });
  }, [output]);
  const hasServer = tool.state !== 'page' && tool.state !== 'broken';

  useEffect(() => {
    if (!hasServer) {
      return undefined;
    }
    send({ type: 'tool.start', projectId, slug });
    const timer = setInterval(() => {
      send({ type: 'tool.seen', projectId, slug });
    }, SEEN_EVERY_MS);
    return () => {
      clearInterval(timer);
    };
  }, [projectId, slug, hasServer, send]);

  const serverAddress = useDeviceAddress(
    projectId,
    tool.state === 'running' ? tool.address : undefined,
    tool.address === undefined ? undefined : props.opened,
    send,
  );
  const shown = tool.state === 'page' && tool.page !== undefined ? daemonHttp(tool.page) : serverAddress;

  return (
    <section className="conversation">
      <header>
        <h2>{tool.name}</h2>
        <span className={`toolState ${tool.state}`}>{STATE_NAMES[tool.state]}</span>
        <button
          type="button"
          title="Show the latest version. A tool with a server starts again."
          onClick={() => {
            if (tool.state === 'running') {
              send({ type: 'tool.start', projectId, slug, restart: true });
            }
            setReloads(reloads + 1);
          }}
        >
          Reload
        </button>
        {tool.state === 'running' || tool.state === 'starting' ? (
          <button
            type="button"
            onClick={() => {
              send({ type: 'tool.stop', projectId, slug });
            }}
          >
            Stop
          </button>
        ) : (
          hasServer && (
            <button
              type="button"
              onClick={() => {
                send({ type: 'tool.start', projectId, slug });
              }}
            >
              {tool.state === 'failed' ? 'Try again' : 'Start'}
            </button>
          )
        )}
        {hasServer && (
          <button
            type="button"
            className={showOutput ? 'selected' : ''}
            onClick={() => {
              setShowOutput(!showOutput);
            }}
          >
            Output
          </button>
        )}
        <button
          type="button"
          title="Start a conversation that asks an agent to change this tool."
          onClick={() => {
            props.onAsk(`Change the ${tool.name} tool (${TOOLS_PATH}/${slug}) so that `);
          }}
        >
          Change it
        </button>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      {shown === undefined ? (
        <div className="toolMessage">
          {tool.state === 'starting' && <p className="empty">Starting {tool.name}...</p>}
          {tool.message !== undefined && <pre>{tool.message}</pre>}
        </div>
      ) : (
        <iframe key={reloads} className="preview" title={tool.name} src={shown} />
      )}
      {showOutput && (
        <pre className="toolOutput" aria-label={`Output of ${tool.name}`}>
          {output === undefined ? 'Loading' : output === '' ? 'No output yet.' : output}
          <span ref={outputEnd} />
        </pre>
      )}
    </section>
  );
}

// Every project's tools in one place, each project's after its name. Opening
// one goes to its project's Tools.
export function YourTools(props: {
  projects: Array<{ id: string; name: string }>;
  tools: Record<string, Array<ToolInfo>>;
  onOpen: (projectId: string, slug: string) => void;
  onNewTool: (projectId: string) => void;
  onGallery: () => void;
  onClose: () => void;
  send: Send;
}) {
  const { projects, send } = props;
  const [query, setQuery] = useState('');
  const projectIds = projects.map((project) => project.id).join(' ');

  // Tools are listed per project, so the panel asks for each project's.
  useEffect(() => {
    for (const projectId of projectIds.split(' ').filter((id) => id !== '')) {
      send({ type: 'tools.list', projectId });
    }
  }, [projectIds, send]);

  const wanted = query.trim().toLowerCase();
  const matches = (tool: ToolInfo) =>
    wanted === '' || `${tool.name} ${tool.description}`.toLowerCase().includes(wanted);
  const shown = projects.map((project) => ({ project, tools: (props.tools[project.id] ?? []).filter(matches) }));
  const count = shown.reduce((sum, entry) => sum + entry.tools.length, 0);

  return (
    <section className="conversation">
      <header>
        <h2>Your tools</h2>
        {projects.length > 0 && (
          <button type="button" onClick={props.onGallery}>
            Gallery
          </button>
        )}
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      <div className="form">
        <input
          aria-label="Search tools"
          placeholder="Search tools"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
        {projects.length === 0 && <p className="empty">Add a project first; tools live in a project.</p>}
        {wanted !== '' && count === 0 && <p className="empty">{`No tool matches "${query.trim()}".`}</p>}
        {shown
          .filter((entry) => wanted === '' || entry.tools.length > 0)
          .map(({ project, tools }) => (
            <div key={project.id} className="toolShelf">
              <h3>{project.name}</h3>
              <div className="toolKeys">
                {tools.map((tool) => (
                  <button
                    key={tool.slug}
                    type="button"
                    className="toolCard"
                    title={tool.state === 'broken' ? tool.message : tool.description}
                    onClick={() => {
                      props.onOpen(project.id, tool.slug);
                    }}
                  >
                    <span className="toolKey" style={tool.color === undefined ? undefined : { background: tool.color }}>
                      {tool.name.charAt(0).toUpperCase()}
                    </span>
                    <strong>{tool.name}</strong>
                    <span className={`toolState ${tool.state}`}>{STATE_NAMES[tool.state]}</span>
                  </button>
                ))}
                <button
                  type="button"
                  className="toolCard newTool"
                  title={`Ask an agent for a tool in ${project.name}.`}
                  onClick={() => {
                    props.onNewTool(project.id);
                  }}
                >
                  <span className="toolKey">+</span>
                  <strong>New tool</strong>
                </button>
              </div>
            </div>
          ))}
      </div>
    </section>
  );
}

// Ideas for tools, by kind. Each can be read, sent to an agent as it is
// (Make it), or put in a new conversation's box to change first.
export function ToolGallery(props: {
  projects: Array<{ id: string; name: string }>;
  projectId: string;
  // The agent Make it sends to, or undefined when none is installed.
  agentName: string | undefined;
  onEditFirst: (projectId: string, text: string) => void;
  onMake: (projectId: string, text: string) => void;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<ToolIdea['kind'] | undefined>();
  const [target, setTarget] = useState(props.projectId);
  const [reading, setReading] = useState<string | undefined>();
  const shown = TOOL_IDEAS.filter((idea) => kind === undefined || idea.kind === kind);

  return (
    <section className="conversation">
      <header>
        <h2>Tool gallery</h2>
        {props.projects.length > 1 && (
          <select
            aria-label="Project"
            title="The project the tool is made in"
            value={target}
            onChange={(event) => {
              setTarget(event.target.value);
            }}
          >
            {props.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        )}
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      <div className="form">
        <div className="chips" role="group" aria-label="Kinds">
          <button
            type="button"
            aria-pressed={kind === undefined}
            onClick={() => {
              setKind(undefined);
            }}
          >
            All
          </button>
          {TOOL_KINDS.map((each) => (
            <button
              key={each}
              type="button"
              aria-pressed={kind === each}
              onClick={() => {
                setKind(each);
              }}
            >
              {each}
            </button>
          ))}
        </div>
        <ul className="toolIdeaCards">
          {shown.map((idea) => (
            <li key={idea.name}>
              <span className="toolKey" style={{ background: idea.color }}>
                {idea.name.charAt(0)}
              </span>
              <div>
                <strong>{idea.name}</strong> <span className="hint">{idea.kind}</span>
                <p>{idea.summary}</p>
                {reading === idea.name && <blockquote>{idea.prompt}</blockquote>}
                <div className="toolbar">
                  <button
                    type="button"
                    disabled={props.agentName === undefined}
                    title={
                      props.agentName === undefined
                        ? 'Install an agent first.'
                        : `Send this request to ${props.agentName} in a new conversation.`
                    }
                    onClick={() => {
                      props.onMake(target, idea.prompt);
                    }}
                  >
                    Make it
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      props.onEditFirst(target, idea.prompt);
                    }}
                  >
                    Edit first
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => {
                      setReading(reading === idea.name ? undefined : idea.name);
                    }}
                  >
                    {reading === idea.name ? 'Hide request' : 'Read request'}
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
