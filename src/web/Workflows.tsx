import { useEffect, useState } from 'react';

import { MAX_COLLECTION } from '../shared/protocol.ts';
import type {
  AgentId,
  AgentInfo,
  AgentSettings,
  ClientMessage,
  Every,
  Preset,
  Project,
  Schedule,
  Workflow,
} from '../shared/protocol.ts';

type Send = (message: ClientMessage) => void;

const UNITS: Array<Every['unit']> = ['minutes', 'hours', 'days'];
const WHEN = [
  { id: 'demand', name: 'On demand' },
  { id: 'every', name: 'Every' },
  { id: 'cron', name: 'Cron' },
  { id: 'once', name: 'Once at' },
] as const;
type When = (typeof WHEN)[number]['id'];

function describeSchedule(workflow: Workflow): string {
  const { schedule } = workflow;
  if (workflow.review === true) {
    return 'Waiting for you to confirm';
  }
  if (!schedule) {
    return 'On demand';
  }
  if ('at' in schedule) {
    return workflow.nextRunAt
      ? `Once at ${new Date(schedule.at).toLocaleString()}`
      : `Ran at ${new Date(schedule.at).toLocaleString()}`;
  }
  const next = workflow.nextRunAt ? new Date(workflow.nextRunAt).toLocaleString() : 'soon';
  const repeat = 'cron' in schedule ? schedule.cron : `Every ${schedule.every} ${schedule.unit}`;
  return `${repeat} · next ${next}`;
}

function whenOf(schedule: Schedule | undefined): When {
  if (!schedule) {
    return 'demand';
  }
  if ('every' in schedule) {
    return 'every';
  }
  return 'cron' in schedule ? 'cron' : 'once';
}

// A time as a datetime-local input shows it: local, to the minute.
function localInput(iso: string | undefined): string {
  if (iso === undefined) {
    return '';
  }
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

// An agent, or a preset that picks an agent and its settings, as one value of a
// select: "agent:<id>" or "preset:<id>".
function runnerChoices(agents: Array<AgentInfo>, presets: Array<Preset>) {
  const installed = agents.filter((agent) => agent.installed);
  return [
    ...installed.map((agent) => ({ value: `agent:${agent.id}`, label: agent.name })),
    ...presets.flatMap((preset) =>
      installed.some((agent) => agent.id === preset.agent)
        ? [{ value: `preset:${preset.id}`, label: `Preset: ${preset.name}` }]
        : [],
    ),
  ];
}

function runnerOf(
  value: string,
  presets: Array<Preset>,
): { agent: AgentId; settings: AgentSettings | undefined } | undefined {
  const [kind, id] = value.split(':');
  const preset = presets.find((candidate) => candidate.id === id);
  if (kind === 'preset' && preset) {
    return { agent: preset.agent, settings: preset.settings };
  }
  const agent = (['claude', 'codex', 'agy', 'opencode'] as const).find((candidate) => candidate === id);
  return kind === 'agent' && agent ? { agent, settings: undefined } : undefined;
}

// Pinned workflows first, then by collection (none first) and title.
function inOrder(workflows: Array<Workflow>): Array<Workflow> {
  return workflows.toSorted(
    (left, right) =>
      Number(right.pinned === true) - Number(left.pinned === true) ||
      (left.collection ?? '').localeCompare(right.collection ?? '') ||
      left.title.localeCompare(right.title),
  );
}

// Every workflow of every project that will run on its schedule, the next to
// run first. Archived ones and one-time runs that are over are left out.
export function ScheduledPanel(props: {
  projects: Array<Project>;
  workflows: Record<string, Array<Workflow>>;
  onOpen: (workflow: Workflow) => void;
  onRan: (projectId: string) => void;
  onClose: () => void;
  send: Send;
}) {
  const { projects, send } = props;

  // Workflows are listed per project, and only once a project's section opened.
  useEffect(() => {
    for (const project of projects) {
      send({ type: 'workflows.list', projectId: project.id });
    }
  }, [projects, send]);

  const scheduled = projects
    .flatMap((project) =>
      (props.workflows[project.id] ?? []).flatMap(({ nextRunAt, ...workflow }) =>
        nextRunAt !== undefined && workflow.archived !== true
          ? [{ project, workflow: { ...workflow, nextRunAt }, at: Date.parse(nextRunAt) }]
          : [],
      ),
    )
    .toSorted((left, right) => left.at - right.at);

  return (
    <section className="conversation">
      <header>
        <h2>Scheduled workflows</h2>
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </header>
      <div className="form">
        {scheduled.length === 0 ? (
          <p className="empty">No workflow runs on a schedule. Give one a schedule in the Workflows section of its project.</p>
        ) : (
          <ul className="scheduled">
            {scheduled.map(({ project, workflow }) => (
              <li key={workflow.id}>
                <div>
                  <strong>{workflow.title || 'Untitled workflow'}</strong>{' '}
                  <span className="hint">
                    {project.name} · {describeSchedule(workflow)}
                  </span>
                </div>
                <div className="toolbar">
                  <button
                    type="button"
                    onClick={() => {
                      props.onOpen(workflow);
                    }}
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    disabled={workflow.review === true}
                    onClick={() => {
                      send({ type: 'workflow.run', projectId: project.id, workflowId: workflow.id });
                      props.onRan(project.id);
                    }}
                  >
                    Run now
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

// The workflows of a project: run one, open it to edit, or start a new one.
export function WorkflowList(props: {
  projectId: string;
  workflows: Array<Workflow> | undefined;
  editingId: string | undefined;
  agents: Array<AgentInfo>;
  presets: Array<Preset>;
  onEdit: (workflow: Workflow | 'new') => void;
  onGallery: () => void;
  onRan: () => void;
  send: Send;
}) {
  const { projectId, send } = props;
  const [showArchived, setShowArchived] = useState(false);
  const all = props.workflows ?? [];
  const archivedCount = all.filter((workflow) => workflow.archived === true).length;
  const shown = inOrder(all.filter((workflow) => (workflow.archived === true) === showArchived));
  const runners = runnerChoices(props.agents, props.presets);

  useEffect(() => {
    send({ type: 'workflows.list', projectId });
  }, [projectId, send]);

  return (
    <section>
      <div className="toolbar">
        <button
          type="button"
          onClick={() => {
            props.onEdit('new');
          }}
        >
          New workflow
        </button>
        <button type="button" title="Ready-made workflows to add to this project." onClick={props.onGallery}>
          Gallery
        </button>
      </div>
      {props.workflows?.length === 0 && <p className="empty">No workflows yet.</p>}
      <ul className="workflows">
        {shown.flatMap((workflow, index) => {
          const group = workflow.pinned === true ? 'Pinned' : workflow.collection;
          const previous = shown[index - 1];
          const previousGroup = previous?.pinned === true ? 'Pinned' : previous?.collection;
          const heading =
            group !== undefined && group !== previousGroup ? (
              <li key={`group:${group}`} className="collection">
                {group}
              </li>
            ) : null;
          return [
            heading,
            <li key={workflow.id} className={workflow.id === props.editingId ? 'selected' : ''}>
              <button
                type="button"
                className="row"
                onClick={() => {
                  props.onEdit(workflow);
                }}
              >
                <strong>{workflow.title || 'Untitled workflow'}</strong>
                <span className="badge">
                  {workflow.archived === true ? 'Archived · ' : ''}
                  {workflow.pinned === true && workflow.collection !== undefined ? `${workflow.collection} · ` : ''}
                  {describeSchedule(workflow)}
                </span>
              </button>
              {workflow.archived !== true && (
                <div className="toolbar">
                  <button
                    type="button"
                    className="quiet"
                    disabled={workflow.review === true}
                    onClick={() => {
                      send({ type: 'workflow.run', projectId, workflowId: workflow.id });
                      props.onRan();
                    }}
                  >
                    Run
                  </button>
                  <select
                    aria-label={`Run ${workflow.title || 'Untitled workflow'} once as`}
                    title="Run this once with another agent or preset. The workflow keeps its own."
                    disabled={workflow.review === true}
                    value=""
                    onChange={(event) => {
                      const runner = runnerOf(event.target.value, props.presets);
                      if (runner) {
                        send({ type: 'workflow.run', projectId, workflowId: workflow.id, ...runner });
                        props.onRan();
                      }
                    }}
                  >
                    <option value="">Run once as</option>
                    {runners.map((runner) => (
                      <option key={runner.value} value={runner.value}>
                        {runner.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </li>,
          ];
        })}
      </ul>
      {archivedCount > 0 && (
        <label className="hint">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(event) => {
              setShowArchived(event.target.checked);
            }}
          />{' '}
          Show archived ({archivedCount})
        </label>
      )}
    </section>
  );
}

export function WorkflowEditor(props: {
  projectId: string;
  workflow: Workflow | undefined;
  // The project's collections, offered while typing one.
  collections: Array<string>;
  agents: Array<AgentInfo>;
  presets: Array<Preset>;
  onClose: () => void;
  send: Send;
}) {
  const { workflow, send } = props;
  const [title, setTitle] = useState(workflow?.title ?? '');
  const [instructions, setInstructions] = useState(workflow?.instructions ?? '');
  const [collection, setCollection] = useState(workflow?.collection ?? '');
  // "agent:<id>", "preset:<id>" or '' for any agent. A saved agent with settings
  // shows as the preset that matches it, if one does.
  const [runner, setRunner] = useState(() => {
    if (workflow?.agent === undefined) {
      return '';
    }
    const settings = JSON.stringify(workflow.settings ?? {});
    const preset = props.presets.find(
      (candidate) => candidate.agent === workflow.agent && JSON.stringify(candidate.settings) === settings,
    );
    return preset && workflow.settings !== undefined ? `preset:${preset.id}` : `agent:${workflow.agent}`;
  });
  const chosen = runnerOf(runner, props.presets);
  const schedule = workflow?.schedule;
  const [when, setWhen] = useState<When>(whenOf(schedule));
  const [every, setEvery] = useState(schedule && 'every' in schedule ? schedule.every : 1);
  const [unit, setUnit] = useState<Every['unit']>(schedule && 'every' in schedule ? schedule.unit : 'hours');
  const [cron, setCron] = useState(schedule && 'cron' in schedule ? schedule.cron : '0 9 * * 1-5');
  const [at, setAt] = useState(localInput(schedule && 'at' in schedule ? schedule.at : undefined));
  // Cron is read in the time zone of whoever saves it.
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  function chosenSchedule(): Schedule | undefined {
    switch (when) {
      case 'demand':
        return undefined;
      case 'every':
        return { every, unit };
      case 'cron':
        return { cron: cron.trim(), timeZone };
      case 'once':
        return { at: new Date(at).toISOString() };
    }
  }

  const ready = instructions.trim() !== '' && !(when === 'cron' && cron.trim() === '') && !(when === 'once' && at === '');

  function save() {
    send({
      type: 'workflow.save',
      projectId: props.projectId,
      id: workflow?.id,
      title,
      instructions,
      agent: chosen?.agent,
      // A plain agent keeps the settings saved before, unless the agent changed.
      settings: runner.startsWith('preset:') ? chosen?.settings : chosen?.agent === workflow?.agent ? workflow?.settings : {},
      schedule: chosenSchedule(),
      collection: collection.trim(),
    });
    props.onClose();
  }

  return (
    <section className="conversation">
      <header>
        <h2>{workflow ? 'Edit workflow' : 'New workflow'}</h2>
        {workflow && (
          <>
            <button
              type="button"
              onClick={() => {
                send({
                  type: 'workflow.update',
                  projectId: props.projectId,
                  workflowId: workflow.id,
                  pinned: workflow.pinned !== true,
                });
              }}
            >
              {workflow.pinned === true ? 'Unpin' : 'Pin'}
            </button>
            <button
              type="button"
              title="The copy runs on demand until you give it a schedule."
              disabled={workflow.review === true}
              onClick={() => {
                send({ type: 'workflow.duplicate', projectId: props.projectId, workflowId: workflow.id });
              }}
            >
              Duplicate
            </button>
            <button
              type="button"
              title="An archived workflow is hidden from the list and does not run on its schedule."
              onClick={() => {
                send({
                  type: 'workflow.update',
                  projectId: props.projectId,
                  workflowId: workflow.id,
                  archived: workflow.archived !== true,
                });
              }}
            >
              {workflow.archived === true ? 'Unarchive' : 'Archive'}
            </button>
          </>
        )}
        {workflow && (
          <button
            type="button"
            onClick={() => {
              send({ type: 'workflow.remove', projectId: props.projectId, workflowId: workflow.id });
              props.onClose();
            }}
          >
            Delete
          </button>
        )}
        <button type="button" onClick={props.onClose}>
          Cancel
        </button>
        <button type="button" disabled={!ready} onClick={save}>
          Save
        </button>
      </header>
      <div className="form">
        {workflow?.review === true && (
          <div className="notice">
            <span>
              This workflow is on hold. It changed outside endjoy, or the device that saved it was removed, so it
              does not run, on its schedule or otherwise, until you read the instructions below and confirm them on the
              computer endjoy runs on.
            </span>
            <button
              type="button"
              onClick={() => {
                send({ type: 'workflow.confirm', projectId: props.projectId, workflowId: workflow.id });
              }}
            >
              Confirm
            </button>
          </div>
        )}
        <input
          aria-label="Title"
          placeholder="Title"
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
        <textarea
          aria-label="Instructions"
          placeholder="What should the agent do each time this runs?"
          rows={12}
          value={instructions}
          onChange={(event) => {
            setInstructions(event.target.value);
          }}
        />
        <div className="toolbar">
          <select
            aria-label="Agent"
            value={runner}
            onChange={(event) => {
              setRunner(event.target.value);
            }}
          >
            <option value="">Any agent</option>
            {runnerChoices(props.agents, props.presets).map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
          <input
            aria-label="Collection"
            placeholder="Collection"
            list="workflow-collections"
            maxLength={MAX_COLLECTION}
            value={collection}
            onChange={(event) => {
              setCollection(event.target.value);
            }}
          />
          <datalist id="workflow-collections">
            {props.collections.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <select
            aria-label="Runs"
            value={when}
            onChange={(event) => {
              setWhen(WHEN.find((candidate) => candidate.id === event.target.value)?.id ?? 'demand');
            }}
          >
            {WHEN.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
          {when === 'every' && (
            <>
              <input
                aria-label="Every"
                type="number"
                min={1}
                max={999}
                value={every}
                onChange={(event) => {
                  setEvery(Math.max(1, Math.round(Number(event.target.value)) || 1));
                }}
              />
              <select
                aria-label="Unit"
                value={unit}
                onChange={(event) => {
                  setUnit(UNITS.find((candidate) => candidate === event.target.value) ?? 'hours');
                }}
              >
                {UNITS.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {candidate}
                  </option>
                ))}
              </select>
            </>
          )}
          {when === 'cron' && (
            <input
              aria-label="Cron expression"
              placeholder="minute hour day month weekday"
              title={`Five fields, or @hourly, @daily, @weekly. Read in ${timeZone}.`}
              value={cron}
              onChange={(event) => {
                setCron(event.target.value);
              }}
            />
          )}
          {when === 'once' && (
            <input
              aria-label="Run at"
              type="datetime-local"
              value={at}
              onChange={(event) => {
                setAt(event.target.value);
              }}
            />
          )}
        </div>
        <p className="empty">
          {when === 'cron' && `Example: 0 9 * * 1-5 runs at 9:00 on weekdays, in ${timeZone}. `}
          Write @ followed by the title of another workflow, such as @Deploy, to run its instructions as part of this one. A
          scheduled workflow runs while endjoy is open. A repeating run missed while it was closed is skipped; a
          one-time run missed that way starts when endjoy opens again.
        </p>
      </div>
    </section>
  );
}
