import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type {
  ClientContext,
  NewSessionRequest,
  SessionConfigOption,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import { tmpdir } from 'node:os';

import type {
  AgentId,
  AgentOptions,
  AgentSettings,
  Choice,
  ConversationEvent,
} from '../shared/protocol.ts';
import { instructionsNote, isOwnTool, openToolSession, TOOL_GUIDE, TOOL_SERVER } from './tools.ts';
import { MAX_OUTPUT_CHARS, newId, now } from './turn.ts';
import type { Turn, TurnHandlers, TurnParams, TurnResult } from './turn.ts';

// Time an agent gets to wind down after a cancel before its process is killed.
const CANCEL_GRACE_MS = 3000;

type ToolEvent = Extract<ConversationEvent, { kind: 'tool' }>;

function describe(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

// Whether a tool call is to one of endjoy's own tools. Most agents name the
// server in the title; Antigravity titles it "MCP Tool <name>" and names the
// server in the input instead.
function ownCall(title: string | null | undefined, input: unknown): boolean {
  if (isOwnTool(title ?? '')) {
    return true;
  }
  if (typeof input !== 'object' || input === null) {
    return false;
  }
  const { ServerName, ToolName } = input as { ServerName?: unknown; ToolName?: unknown };
  return ServerName === TOOL_SERVER && typeof ToolName === 'string' && isOwnTool(`${TOOL_SERVER}_${ToolName}`);
}

// ACP agents describe what can be chosen in a session as config options, each
// with a category. These are the categories endjoy's three settings map to.
const SETTINGS: Array<{ key: keyof AgentSettings; category: string }> = [
  { key: 'model', category: 'model' },
  { key: 'effort', category: 'thought_level' },
  { key: 'mode', category: 'mode' },
];

function choicesFor(options: Array<SessionConfigOption>, category: string): Array<Choice> {
  const option = options.find((candidate) => candidate.category === category);
  if (option?.type !== 'select') {
    return [];
  }
  return option.options
    .flatMap((entry) => ('options' in entry ? entry.options : [entry]))
    .map((entry) => ({ id: entry.value, name: entry.name, description: entry.description ?? '' }));
}

// Starts the agent's program and returns it with the message stream to talk to it.
function launch(command: Array<string>, cwd: string) {
  const child = Bun.spawn(command, { cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const toAgent = new WritableStream<Uint8Array>({
    async write(chunk) {
      await child.stdin.write(chunk);
      await child.stdin.flush();
    },
  });
  return { child, stream: ndJsonStream(toAgent, child.stdout) };
}

// Asks an ACP agent which models, thinking levels and modes it offers. The agent
// only tells this for a session, so one is opened and closed again right away.
export async function acpOptions(agent: AgentId, command: Array<string>): Promise<AgentOptions> {
  const cwd = tmpdir();
  const { child, stream } = launch(command, cwd);
  try {
    return await client({ name: 'endjoy' }).connectWith(stream, async (context) => {
      const initialized = await context.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: 'endjoy', version: '0.0.0' },
      });
      const created = await context.request(methods.agent.session.new, { cwd, mcpServers: [] });
      if (initialized.agentCapabilities?.sessionCapabilities?.close) {
        await context.request(methods.agent.session.close, { sessionId: created.sessionId });
      }
      const offered = created.configOptions ?? [];
      return {
        agent,
        models: choicesFor(offered, 'model'),
        efforts: choicesFor(offered, 'thought_level'),
        modes: choicesFor(offered, 'mode'),
        speeds: [],
      };
    });
  } finally {
    child.kill();
  }
}

// How long an agent gets to announce its commands once a session is open.
const COMMANDS_WAIT_MS = 3000;

// The slash commands an ACP agent offers in a project folder. The agent
// announces them in a session update right after a session opens, so one is
// opened in the folder and closed again.
export async function acpCommands(command: Array<string>, cwd: string): Promise<Array<Choice>> {
  const { child, stream } = launch(command, cwd);
  const { promise: announced, resolve } = Promise.withResolvers<Array<Choice>>();
  try {
    return await client({ name: 'endjoy' })
      .onNotification(methods.client.session.update, ({ params: notification }) => {
        const { update } = notification;
        if (update.sessionUpdate === 'available_commands_update') {
          resolve(
            update.availableCommands.map((entry) => ({
              id: entry.name,
              name: `/${entry.name}`,
              description: entry.description,
            })),
          );
        }
      })
      .connectWith(stream, async (context) => {
        const initialized = await context.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: 'endjoy', version: '0.0.0' },
        });
        const created = await context.request(methods.agent.session.new, { cwd, mcpServers: [] });
        const timer = setTimeout(() => {
          resolve([]);
        }, COMMANDS_WAIT_MS);
        const commands = await announced;
        clearTimeout(timer);
        if (initialized.agentCapabilities?.sessionCapabilities?.close) {
          await context.request(methods.agent.session.close, { sessionId: created.sessionId });
        }
        return commands;
      });
  } finally {
    child.kill();
  }
}

// Runs one request in an agent that speaks the Agent Client Protocol over its
// standard input and output, such as `agy acp` or `opencode acp`.
export function startAcpTurn(command: Array<string>, params: TurnParams, handlers: TurnHandlers): Turn {
  const { child, stream } = launch(command, params.cwd);
  const abort = new AbortController();
  const bridge = openToolSession(handlers, abort.signal);

  let context: ClientContext | undefined;
  let sessionId: string | undefined;
  let stopped = false;
  // While an old session loads, the agent replays its history. That is already stored.
  let replaying = false;
  let reply = '';
  const tools = new Map<string, ToolEvent>();
  const ownCalls = new Set<string>();

  function flushReply(): void {
    if (reply.trim() !== '') {
      handlers.onEvent({ kind: 'assistant', id: newId(), at: now(), text: reply });
    }
    reply = '';
  }

  function onUpdate(update: SessionUpdate): void {
    if (replaying) {
      return;
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content.type === 'text') {
        reply += update.content.text;
        handlers.onDelta(update.content.text);
      }
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      // endjoy's own tools show as question cards and suggestions, not as tool steps.
      if (ownCall(update.title, update.rawInput)) {
        ownCalls.add(update.toolCallId);
      }
      if (ownCalls.has(update.toolCallId)) {
        return;
      }
      // Text written before a tool call is a message of its own.
      flushReply();
      const known = tools.get(update.toolCallId);
      const status = update.status ?? 'in_progress';
      const output = describe(update.rawOutput).slice(0, MAX_OUTPUT_CHARS);
      const tool: ToolEvent = {
        kind: 'tool',
        id: update.toolCallId,
        at: known?.at ?? now(),
        name: update.title ?? known?.name ?? 'Tool',
        input: describe(update.rawInput) || (known?.input ?? ''),
        status: status === 'completed' ? 'done' : status === 'failed' ? 'failed' : 'running',
        output: output === '' ? known?.output : output,
      };
      tools.set(tool.id, tool);
      handlers.onEvent(tool);
    }
  }

  const app = client({ name: 'endjoy' })
    .onNotification(methods.client.session.update, ({ params: notification }) => {
      onUpdate(notification.update);
    })
    .onRequest(methods.client.session.requestPermission, async ({ params: request, signal }) => {
      // endjoy's own tools only talk to the user, so they need no approval.
      const own = ownCall(request.toolCall.title, request.toolCall.rawInput);
      const allowed =
        own ||
        (await handlers.requestApproval(
          request.toolCall.title ?? 'Tool',
          describe(request.toolCall.rawInput),
          signal,
        ));
      const wanted = allowed ? 'allow_once' : 'reject_once';
      const option = request.options.find((candidate) => candidate.kind === wanted);
      return {
        outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
      };
    });

  async function run(agent: ClientContext): Promise<TurnResult> {
    context = agent;
    const initialized = await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'endjoy', version: '0.0.0' },
    });
    const capabilities = initialized.agentCapabilities;
    const session: NewSessionRequest = { cwd: params.cwd, mcpServers: [bridge.server] };
    let id = params.sessionId;
    let offered: Array<SessionConfigOption> | null | undefined;
    if (id !== undefined && capabilities?.sessionCapabilities?.resume) {
      const resumed = await agent.request(methods.agent.session.resume, { ...session, sessionId: id });
      offered = resumed.configOptions;
    } else if (id !== undefined && capabilities?.loadSession === true) {
      replaying = true;
      const loaded = await agent.request(methods.agent.session.load, { ...session, sessionId: id });
      offered = loaded.configOptions;
      replaying = false;
    } else {
      const created = await agent.request(methods.agent.session.new, session);
      id = created.sessionId;
      offered = created.configOptions;
    }
    sessionId = id;
    handlers.onSessionId(id);

    // Apply what the user picked, where it differs from what the session has.
    for (const { key, category } of SETTINGS) {
      const wanted = params.settings[key];
      const option = offered?.find((candidate) => candidate.category === category);
      if (wanted !== undefined && option?.type === 'select' && option.currentValue !== wanted) {
        await agent.request(methods.agent.session.setConfigOption, {
          sessionId: id,
          configId: option.id,
          value: wanted,
        });
      }
    }

    const response = await agent.request(methods.agent.session.prompt, {
      sessionId: id,
      // A new session has no instructions from endjoy yet, so they go with its first message.
      prompt: [
        {
          type: 'text',
          text: [
            params.sessionId === undefined ? TOOL_GUIDE : '',
            params.announceInstructions ? instructionsNote(params.instructions) : '',
            params.text,
          ]
            .filter((part) => part !== '')
            .join('\n\n'),
        },
      ],
    });
    flushReply();
    const finished = response.stopReason === 'end_turn' || response.stopReason === 'cancelled';
    return finished ? {} : { error: `The agent stopped early: ${response.stopReason}.` };
  }

  async function consume(): Promise<TurnResult> {
    try {
      return await app.connectWith(stream, run);
    } catch (error) {
      flushReply();
      if (stopped) {
        return {};
      }
      return { error: error instanceof Error ? error.message : describe(error) };
    } finally {
      bridge.close();
      child.kill();
    }
  }

  return {
    done: consume(),
    stop() {
      stopped = true;
      abort.abort();
      if (context && sessionId !== undefined) {
        void context.notify(methods.agent.session.cancel, { sessionId });
      }
      setTimeout(() => {
        child.kill();
      }, CANCEL_GRACE_MS);
    },
  };
}
