import { z } from 'zod';

import type { ConversationEvent } from '../shared/protocol.ts';
import { accountEnv } from './accounts.ts';
import { instructionsNote, openToolSession, TOOL_GUIDE, TOOL_SERVER } from './tools.ts';
import { MAX_OUTPUT_CHARS, newId, now } from './turn.ts';
import type { Turn, TurnHandlers, TurnParams, TurnResult } from './turn.ts';
import { codexSkillFiles, codexUsage } from './usage.ts';

const FULL_PERCENT = 100;

// Time Codex gets to wind down after an interrupt before its process is killed.
const INTERRUPT_GRACE_MS = 3000;

// Shapes of the `codex app-server` messages this driver reads. The full protocol
// can be printed with `codex app-server generate-ts`; only the used fields are listed.
const WireMessage = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});
const ThreadResponse = z.object({ thread: z.object({ id: z.string() }) });
const TurnResponse = z.object({ turn: z.object({ id: z.string() }) });
const Delta = z.object({ delta: z.string() });
const Item = z.object({
  type: z.string(),
  id: z.string(),
  text: z.string().optional(),
  command: z.string().optional(),
  aggregatedOutput: z.string().nullish(),
  status: z.string().optional(),
  changes: z.array(z.object({ path: z.string() })).optional(),
  server: z.string().optional(),
  tool: z.string().optional(),
});
const ItemNotification = z.object({ item: Item });
// `codexErrorInfo` names the cause, such as "usageLimitExceeded".
const TurnFailure = z.object({ message: z.string(), codexErrorInfo: z.unknown().optional() });
const TurnCompleted = z.object({
  turn: z.object({ status: z.string(), error: TurnFailure.nullable() }),
});
const ErrorNotification = z.object({
  error: TurnFailure,
  willRetry: z.boolean(),
});
const CommandApproval = z.object({
  command: z.string().nullish(),
  reason: z.string().nullish(),
});
const FileApproval = z.object({ reason: z.string().nullish() });
// Extra network or file access Codex asks for beyond its sandbox. Both parts are
// passed back unchanged when the user allows them.
const PermissionsApproval = z.object({
  reason: z.string().nullish(),
  permissions: z.object({ network: z.unknown().nullable(), fileSystem: z.unknown().nullable() }),
});

type ToolEvent = Extract<ConversationEvent, { kind: 'tool' }>;

// The requests this driver sends, and the message envelope they travel in.
type RequestParams =
  | { clientInfo: { name: string; title: string; version: string }; capabilities: null }
  | { cwd: string; developerInstructions: string | null; config: ToolConfig }
  | { threadId: string; cwd: string; excludeTurns: boolean; config: ToolConfig }
  | TurnStart
  | { threadId: string; turnId: string }
  | { threadId: string }
  | {
      threadId: string;
      expectedTurnId: string;
      input: Array<{ type: 'text'; text: string; text_elements: Array<never> }>;
    };

// Codex settings that add endjoy's tool bridge as an MCP server for one turn.
type ToolConfig = Record<
  string,
  {
    command: string;
    args: Array<string>;
    env: Record<string, string>;
    tool_timeout_sec: number;
    default_tools_approval_mode: 'approve';
  }
>;

// A tool such as ask_user waits for the user, who may take a while to answer.
const TOOL_TIMEOUT_SEC = 86_400;

interface GrantedPermissions {
  network?: unknown;
  fileSystem?: unknown;
}

interface OutgoingMessage {
  id?: number | string;
  method?: string;
  params?: RequestParams;
  result?: { decision: 'accept' | 'decline' } | { permissions: GrantedPermissions; scope: 'turn' };
  error?: { code: number; message: string };
}

type SandboxPolicy =
  | { type: 'readOnly'; networkAccess: boolean }
  | {
      type: 'workspaceWrite';
      writableRoots: Array<string>;
      networkAccess: boolean;
      excludeTmpdirEnvVar: boolean;
      excludeSlashTmp: boolean;
    }
  | { type: 'dangerFullAccess' };

type UserInput =
  | { type: 'text'; text: string; text_elements: Array<never> }
  | { type: 'skill'; name: string; path: string };

// A line of the message that starts with /name, as the skill picker writes it.
const SKILL_LINE = /^\/([\w:.-]+)(?=\s|$)/m;

// The message as Codex takes it: a /name line that names one of its skills
// becomes a skill input, so Codex loads that skill, and the rest stays text.
async function codexInput(text: string, cwd: string): Promise<Array<UserInput>> {
  const asked = SKILL_LINE.exec(text);
  if (!asked) {
    return [{ type: 'text', text, text_elements: [] }];
  }
  const skill = (await codexSkillFiles(cwd).catch(() => [])).find((candidate) => candidate.name === asked[1]);
  if (!skill) {
    return [{ type: 'text', text, text_elements: [] }];
  }
  const rest = text.replace(SKILL_LINE, '').trim();
  return [
    { type: 'skill', name: skill.name, path: skill.path },
    { type: 'text', text: rest === '' ? `Use the ${skill.name} skill.` : rest, text_elements: [] },
  ];
}

interface TurnStart {
  threadId: string;
  input: Array<UserInput>;
  model?: string;
  effort?: string;
  approvalPolicy?: 'on-request' | 'never';
  sandboxPolicy?: SandboxPolicy;
  // The speed of this turn only, "default" for Standard. The thread's own tier stays as it is.
  serviceTierForTurn: string;
}

type CodexMode = Pick<TurnStart, 'approvalPolicy' | 'sandboxPolicy'>;

// The approval policy and sandbox behind each mode of CODEX_MODES.
function codexMode(mode: string | undefined): CodexMode {
  switch (mode) {
    case 'read-only':
      return { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
    case 'auto':
      return {
        approvalPolicy: 'on-request',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    case 'full-access':
      return { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } };
    default:
      return {};
  }
}

// JSON-RPC's code for a method the receiver does not implement.
const METHOD_NOT_FOUND = -32_601;

function toolFor(item: z.infer<typeof Item>): ToolEvent | undefined {
  let name: string;
  let input: string;
  if (item.type === 'commandExecution') {
    name = 'Run command';
    input = item.command ?? '';
  } else if (item.type === 'fileChange') {
    name = 'Edit files';
    input = (item.changes ?? []).map((change) => change.path).join('\n');
  } else if (item.type === 'mcpToolCall' && item.server === TOOL_SERVER) {
    // endjoy's own tools show as question cards and suggestions, not as steps.
    return undefined;
  } else if (item.type === 'mcpToolCall') {
    name = `${item.server ?? 'mcp'}: ${item.tool ?? 'tool'}`;
    input = '';
  } else {
    return undefined;
  }
  let status: ToolEvent['status'] = 'failed';
  if (item.status === 'inProgress') {
    status = 'running';
  } else if (item.status === 'completed') {
    status = 'done';
  }
  return {
    kind: 'tool',
    id: item.id,
    at: now(),
    name,
    input,
    status,
    output: (item.aggregatedOutput ?? '').slice(0, MAX_OUTPUT_CHARS),
  };
}

// Runs one request in Codex through `codex app-server`, which speaks JSON-RPC
// over its standard input and output, one message per line.
export function startCodexTurn(params: TurnParams, handlers: TurnHandlers): Turn {
  const child = Bun.spawn(['codex', 'app-server'], {
    cwd: params.cwd,
    env: accountEnv(params.account),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const abort = new AbortController();
  // endjoy's tools reach Codex through the same bridge the ACP agents use.
  const bridge = openToolSession(handlers, abort.signal);
  const toolConfig = {
    [`mcp_servers.${TOOL_SERVER}`]: {
      command: bridge.server.command,
      args: bridge.server.args,
      env: Object.fromEntries(bridge.server.env.map((variable) => [variable.name, variable.value])),
      tool_timeout_sec: TOOL_TIMEOUT_SEC,
      // endjoy's tools only talk to the user, so Codex need not ask before using them.
      default_tools_approval_mode: 'approve',
    },
  } satisfies ToolConfig;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const completed = Promise.withResolvers<TurnResult>();
  let nextId = 1;
  let stopped = false;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let lastError: string | undefined;
  let outOfUsage = false;

  function write(message: OutgoingMessage): void {
    void child.stdin.write(`${JSON.stringify(message)}\n`);
    void child.stdin.flush();
  }

  // Sends a request and checks the answer against the shape the caller expects.
  async function request<T>(
    method: string,
    requestParams: RequestParams,
    answerShape: z.ZodType<T>,
  ): Promise<T> {
    const id = nextId;
    nextId += 1;
    const answer = new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    write({ id, method, params: requestParams });
    return answerShape.parse(await answer);
  }

  async function approve(id: number | string, toolName: string, input: string): Promise<void> {
    const allowed = await handlers.requestApproval(toolName, input, abort.signal);
    write({ id, result: { decision: allowed ? 'accept' : 'decline' } });
  }

  // Allowing grants what Codex asked for, for this turn only. Denying grants nothing.
  async function grant(id: number | string, request: z.infer<typeof PermissionsApproval>): Promise<void> {
    const { network, fileSystem } = request.permissions;
    const input = [request.reason ?? '', JSON.stringify({ network, fileSystem }, null, 2)]
      .filter((part) => part !== '')
      .join('\n\n');
    const allowed = await handlers.requestApproval('Grant extra access', input, abort.signal);
    const permissions: GrantedPermissions = {};
    if (allowed && network !== null) {
      permissions.network = network;
    }
    if (allowed && fileSystem !== null) {
      permissions.fileSystem = fileSystem;
    }
    write({ id, result: { permissions, scope: 'turn' } });
  }

  function onNotification(method: string, payload: unknown): void {
    if (method === 'item/agentMessage/delta') {
      handlers.onDelta(Delta.parse(payload).delta);
    } else if (method === 'item/started' || method === 'item/completed') {
      const { item } = ItemNotification.parse(payload);
      const tool = toolFor(item);
      if (tool) {
        handlers.onEvent(tool);
      } else if (item.type === 'contextCompaction' && method === 'item/completed') {
        handlers.onEvent({ kind: 'note', id: item.id, at: now(), text: 'Conversation compacted.' });
      } else if (item.type === 'agentMessage' && method === 'item/completed' && item.text) {
        handlers.onEvent({ kind: 'assistant', id: item.id, at: now(), text: item.text });
      }
    } else if (method === 'error') {
      const failure = ErrorNotification.parse(payload);
      outOfUsage ||= failure.error.codexErrorInfo === 'usageLimitExceeded';
      if (!failure.willRetry) {
        lastError = failure.error.message;
      }
    } else if (method === 'turn/completed') {
      const { turn } = TurnCompleted.parse(payload);
      outOfUsage ||= turn.error?.codexErrorInfo === 'usageLimitExceeded';
      const failed = turn.status === 'failed';
      completed.resolve(
        failed ? { error: turn.error?.message ?? lastError ?? 'Codex failed.', outOfUsage } : {},
      );
    }
  }

  function onMessage(line: string): void {
    const message = WireMessage.parse(JSON.parse(line));
    if (message.method === undefined) {
      const waiting = typeof message.id === 'number' ? pending.get(message.id) : undefined;
      if (waiting && message.error) {
        waiting.reject(new Error(message.error.message));
      } else {
        waiting?.resolve(message.result);
      }
    } else if (message.id === undefined) {
      onNotification(message.method, message.params);
    } else if (message.method === 'item/commandExecution/requestApproval') {
      const approval = CommandApproval.parse(message.params);
      void approve(message.id, 'Run command', approval.command ?? approval.reason ?? '');
    } else if (message.method === 'item/fileChange/requestApproval') {
      void approve(message.id, 'Edit files', FileApproval.parse(message.params).reason ?? '');
    } else if (message.method === 'item/permissions/requestApproval') {
      void grant(message.id, PermissionsApproval.parse(message.params));
    } else {
      // A request this driver has no answer for. Saying so keeps Codex from waiting.
      write({ id: message.id, error: { code: METHOD_NOT_FOUND, message: 'Not supported by endjoy.' } });
    }
  }

  async function read(): Promise<void> {
    const decoder = new TextDecoder();
    let buffered = '';
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim() !== '') {
          onMessage(line);
        }
      }
    }
    // The process ended. If no turn result came first, that is a failure.
    completed.resolve({ error: lastError ?? 'Codex ended without a result.' });
  }

  async function run(): Promise<TurnResult> {
    const reading = read().catch((error: unknown) => {
      completed.resolve({ error: error instanceof Error ? error.message : String(error) });
    });
    await request(
      'initialize',
      { clientInfo: { name: 'endjoy', title: 'endjoy', version: '0.0.0' }, capabilities: null },
      z.object({}),
    );
    write({ method: 'initialized' });

    let thread: z.infer<typeof ThreadResponse>;
    if (params.sessionId === undefined) {
      thread = await request(
        'thread/start',
        {
          cwd: params.cwd,
          developerInstructions: `${TOOL_GUIDE}\n\n${instructionsNote(params.instructions)}`.trim(),
          config: toolConfig,
        },
        ThreadResponse,
      );
    } else {
      thread = await request(
        params.forkSession ? 'thread/fork' : 'thread/resume',
        { threadId: params.sessionId, cwd: params.cwd, excludeTurns: true, config: toolConfig },
        ThreadResponse,
      );
    }
    threadId = thread.thread.id;
    handlers.onSessionId(threadId);

    if (params.compact) {
      // Codex compacts as a turn of its own, which ends with turn/completed.
      // It takes no note on what to keep.
      await request('thread/compact/start', { threadId }, z.unknown());
      const result = await completed.promise;
      child.kill();
      await reading;
      return result;
    }
    const turnStart: TurnStart = {
      threadId,
      input: await codexInput(params.text, params.cwd),
      ...codexMode(params.settings.mode),
      serviceTierForTurn: params.settings.speed ?? 'default',
    };
    if (params.settings.model !== undefined) {
      turnStart.model = params.settings.model;
    }
    if (params.settings.effort !== undefined) {
      turnStart.effort = params.settings.effort;
    }
    const started = await request('turn/start', turnStart, TurnResponse);
    turnId = started.turn.id;
    for (const text of early.splice(0)) {
      void steer(text);
    }
    const result = await completed.promise;
    child.kill();
    await reading;
    if (result.outOfUsage === true) {
      // The error does not carry the reset time; the account's limits do.
      const usage = await codexUsage(params.account);
      result.resetsAt = usage.limits
        .filter((limit) => limit.usedPercent >= FULL_PERCENT)
        .flatMap((limit) => (limit.resetsAt === undefined ? [] : [limit.resetsAt]))
        .toSorted((a, b) => a.localeCompare(b))
        .at(-1);
    }
    return result;
  }

  async function consume(): Promise<TurnResult> {
    try {
      const result = await run();
      return stopped ? {} : result;
    } catch (error) {
      return stopped ? {} : { error: error instanceof Error ? error.message : String(error) };
    } finally {
      bridge.close();
      child.kill();
    }
  }

  // Hands Codex a message while it works, as part of the running turn. One sent
  // before the turn has started waits for it.
  const early: Array<string> = [];
  async function steer(text: string): Promise<void> {
    if (threadId === undefined || turnId === undefined) {
      early.push(text);
      return;
    }
    try {
      await request(
        'turn/steer',
        { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] },
        z.unknown(),
      );
    } catch (error) {
      handlers.onEvent({
        kind: 'error',
        id: newId(),
        at: now(),
        message: `Codex did not take the message sent while it worked: ${error instanceof Error ? error.message : String(error)}. Send it again.`,
      });
    }
  }

  return {
    done: consume(),
    steer(text) {
      void steer(text);
    },
    stop() {
      stopped = true;
      abort.abort();
      if (threadId !== undefined && turnId !== undefined) {
        write({ id: nextId, method: 'turn/interrupt', params: { threadId, turnId } });
        nextId += 1;
      }
      setTimeout(() => {
        child.kill();
      }, INTERRUPT_GRACE_MS);
    },
  };
}
