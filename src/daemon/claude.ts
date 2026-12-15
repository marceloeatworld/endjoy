import { randomUUID } from 'node:crypto';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import type { Account, AgentOptions, AgentUsage, Choice, ConversationEvent } from '../shared/protocol.ts';
import { accountEnv } from './accounts.ts';
import {
  changedInstructionsNote,
  claudeToolServer,
  instructionsNote,
  TOOL_GUIDE,
  TOOL_SERVER,
} from './tools.ts';
import { MAX_OUTPUT_CHARS, now } from './turn.ts';
import type { Turn, TurnHandlers, TurnParams, TurnResult } from './turn.ts';

function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((block: unknown) =>
      typeof block === 'object' && block !== null && 'text' in block && typeof block.text === 'string'
        ? block.text
        : '',
    )
    .join('');
}

// Claude Code's permission modes, with the names and descriptions its own apps use.
const MODES = [
  { id: 'default', name: 'Manual', description: 'Ask before file edits and commands that are not already allowed.' },
  { id: 'acceptEdits', name: 'Accept edits', description: 'Approve project file edits. Ask before other actions.' },
  { id: 'plan', name: 'Plan', description: 'Explore and propose a plan before changing files.' },
  { id: 'auto', name: 'Auto', description: 'Claude reviews actions automatically.' },
  { id: 'dontAsk', name: "Don't ask", description: 'Run only pre-approved tools. Deny anything else.' },
  {
    id: 'bypassPermissions',
    name: 'Bypass permissions',
    description: 'Skip permission checks. Use only in an isolated environment you trust.',
  },
];
const ModeSchema = z.enum(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
const EffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

// Starts Claude Code without sending it a message, asks it something, and closes
// it again. Nothing is spent. `options` decides which folder and settings it sees.
async function askClaude<T>(options: Options, ask: (run: Query) => Promise<T>): Promise<T> {
  const idle = Promise.withResolvers<void>();
  // An input that never sends a message and ends when `idle` resolves.
  const noInput: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await idle.promise;
        return { done: true, value: undefined };
      },
    }),
  };
  const claudePath = Bun.which('claude');
  const run = query({
    prompt: noInput,
    options: claudePath === null ? options : { ...options, pathToClaudeCodeExecutable: claudePath },
  });
  try {
    return await ask(run);
  } finally {
    idle.resolve();
    run.close();
  }
}

// Which models this account can use, asked from Claude Code itself.
// Claude Code's one speed beyond Standard, on the models that support it.
const FAST = {
  id: 'fast',
  name: 'Fast',
  description: 'Faster replies. On a Claude plan it is paid from usage credits, which must be on in Claude settings.',
};

export async function claudeOptions(): Promise<AgentOptions> {
  const models = await askClaude({ settingSources: [] }, async (run) => run.supportedModels());
  return {
    agent: 'claude',
    models: models.map((model) => ({
      id: model.value,
      name: model.displayName,
      description: model.description,
      speeds: model.supportsFastMode === true ? [FAST.id] : [],
    })),
    efforts: EffortSchema.options.map((id) => ({ id, name: id, description: '' })),
    modes: MODES,
    speeds: [FAST],
  };
}

// The skills and slash commands Claude Code offers in a project folder: its own,
// the user's, the project's and those of plugins.
export async function claudeSkills(cwd: string): Promise<Array<Choice>> {
  const commands = await askClaude({ cwd }, async (run) => run.supportedCommands());
  return commands.map((command) => ({
    id: command.name,
    name: `/${command.name}`,
    description: command.description,
  }));
}

// Claude Code reports a usage limit only while it works, as an event in the
// turn. The latest value of each limit is kept here for the usage display.
const LIMIT_NAMES = {
  five_hour: '5 hours',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
  seven_day_overage_included: 'Weekly, extra usage included',
  overage: 'Extra usage',
};
// Keyed by account id, '' for the default sign-in, then by limit.
type Limits = Map<string, AgentUsage['limits'][number]>;
const seenLimits = new Map<string, Limits>();
const PERCENT = 100;
const MS = 1000;

// The signed-in account, asked from Claude Code without sending it a message,
// plus the limits seen in turns since the daemon started.
export async function claudeUsage(saved: Account | undefined): Promise<AgentUsage> {
  // An API key account has no sign-in or plan limits to ask about: the provider bills each use.
  if (saved?.api !== undefined) {
    const provider = new URL(saved.api.baseUrl).host;
    return {
      agent: 'claude',
      accountId: saved.id,
      account: provider,
      plan: 'API key',
      limits: [],
      note: `Billed by ${provider} for each use.`,
    };
  }
  const account = await askClaude({ settingSources: [], env: accountEnv(saved) }, async (run) =>
    run.accountInfo(),
  );
  const limits = seenLimits.get(saved?.id ?? '') ?? (new Map() as Limits);
  const signedIn = account.email !== undefined || account.apiKeySource !== undefined;
  let note = '';
  if (!signedIn) {
    note = 'Not signed in.';
  } else if (limits.size === 0) {
    note = 'Claude Code reports its limits while it works. Send a message to see them.';
  }
  return {
    agent: 'claude',
    accountId: saved?.id,
    account: account.email ?? account.apiKeySource ?? '',
    plan: account.subscriptionType ?? '',
    limits: [...limits.values()],
    note,
  };
}

// How Claude Code names the tools of endjoy's own server. Their calls show as
// question cards and suggestions, not as tool steps.
const OWN_TOOL_PREFIX = `mcp__${TOOL_SERVER}__`;

// Runs one request in Claude Code and reports what happens through `handlers`.
// The user's installed Claude Code and its sign-in are used as they are.
export function startClaudeTurn(
  params: TurnParams,
  handlers: TurnHandlers,
): Turn {
  const abort = new AbortController();
  // Messages not yet handed to Claude Code, and the ids of those it has not
  // answered yet. A message sent while it works joins both.
  const outbox: Array<SDKUserMessage> = [];
  const unanswered = new Set<string>();
  // Commands and helper agents Claude Code left running after it replied.
  let backgroundTasks = 0;
  // Set when Claude Code reports that a usage limit rejected this request.
  let rejectedUntil: string | undefined;
  let rejected = false;
  // Whether the main agent wrote anything or called a tool in this request.
  let replied = false;
  // What Claude Code said when a request failed before the model answered, such
  // as "Not logged in". It comes as a reply but is not one.
  let failure: string | undefined;
  let ended = false;
  let wake = Promise.withResolvers<void>();

  function post(text: string): void {
    const uuid = randomUUID();
    unanswered.add(uuid);
    outbox.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
      priority: 'now',
      uuid,
    });
    wake.resolve();
  }

  const retryNoteId = randomUUID();

  function finished(): void {
    ended = true;
    wake.resolve();
  }

  // The input stream stays open until the last result arrives: Claude Code sends
  // permission requests over the same channel and needs it open to get answers.
  async function* input(): AsyncGenerator<SDKUserMessage> {
    while (!ended || outbox.length > 0) {
      const next = outbox.shift();
      if (next) {
        yield next;
      } else {
        wake = Promise.withResolvers<void>();
        await wake.promise;
      }
    }
  }

  // A resumed session keeps the system prompt it started with, so changed
  // instructions reach it with the message instead.
  if (params.compact) {
    // Claude Code runs its own /compact command when it reads it as a message.
    post(`/compact ${params.text}`.trim());
  } else {
    post(
      params.sessionId !== undefined && params.announceInstructions
        ? `${changedInstructionsNote(params.instructions)}\n\n${params.text}`
        : params.text,
    );
  }

  const options: Options = {
    cwd: params.cwd,
    abortController: abort,
    includePartialMessages: true,
    permissionMode: ModeSchema.catch('default').parse(params.settings.mode),
    // endjoy's own tools reach the agent as an MCP server named after TOOL_SERVER.
    mcpServers: { [TOOL_SERVER]: claudeToolServer(handlers, abort.signal) },
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: `${TOOL_GUIDE}\n\n${instructionsNote(params.systemInstructions)}`,
    },
    // Questions go through endjoy's ask_user, which the app can show and answer.
    disallowedTools: ['AskUserQuestion'],
    // Set either way, so Standard stays Standard whatever the user's own Claude settings say.
    settings: { fastMode: params.settings.speed === FAST.id },
    env: accountEnv(params.account),
    canUseTool: async (toolName, toolInput, { signal }) => {
      // endjoy's own tools only talk to the user, so they need no approval.
      if (toolName.startsWith(OWN_TOOL_PREFIX)) {
        return { behavior: 'allow', updatedInput: toolInput };
      }
      const allowed = await handlers.requestApproval(
        toolName,
        JSON.stringify(toolInput, null, 2),
        signal,
      );
      return allowed
        ? { behavior: 'allow', updatedInput: toolInput }
        : { behavior: 'deny', message: 'The user denied this action.' };
    },
  };
  if (options.permissionMode === 'bypassPermissions') {
    options.allowDangerouslySkipPermissions = true;
  }
  if (params.settings.model !== undefined) {
    options.model = params.settings.model;
  }
  const effort = EffortSchema.safeParse(params.settings.effort);
  if (effort.success) {
    options.effort = effort.data;
  }
  if (params.sessionId !== undefined) {
    options.resume = params.sessionId;
    options.forkSession = params.forkSession;
  }
  // Use the Claude Code the user installed, so its version and sign-in apply.
  const claudePath = Bun.which('claude');
  if (claudePath !== null) {
    options.pathToClaudeCodeExecutable = claudePath;
  }
  const run = query({ prompt: input(), options });

  const tools = new Map<string, Extract<ConversationEvent, { kind: 'tool' }>>();

  function handle(message: SDKMessage): TurnResult | undefined {
    if ('session_id' in message && typeof message.session_id === 'string') {
      handlers.onSessionId(message.session_id);
    }
    // Messages of helper agents are skipped for now; only the main agent is shown.
    if ('parent_tool_use_id' in message && message.parent_tool_use_id !== null) {
      return undefined;
    }
    if (message.type === 'stream_event') {
      const { event } = message;
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        handlers.onDelta(event.delta.text);
      }
    } else if (message.type === 'assistant' && message.error !== undefined) {
      failure = textOf(message.message.content).trim() || message.error;
    } else if (message.type === 'assistant') {
      for (const [index, block] of message.message.content.entries()) {
        replied ||= block.type === 'tool_use' || (block.type === 'text' && block.text.trim() !== '');
        if (block.type === 'text' && block.text.trim() !== '') {
          handlers.onEvent({
            kind: 'assistant',
            id: `${message.uuid}-${index}`,
            at: now(),
            text: block.text,
          });
        } else if (block.type === 'thinking' && block.thinking.trim() !== '') {
          // Newer models write their notes between steps here instead of as text.
          handlers.onEvent({
            kind: 'note',
            id: `${message.uuid}-${index}`,
            at: now(),
            text: block.thinking,
          });
        } else if (block.type === 'tool_use' && !block.name.startsWith(OWN_TOOL_PREFIX)) {
          const tool = {
            kind: 'tool',
            id: block.id,
            at: now(),
            name: block.name,
            input: JSON.stringify(block.input, null, 2),
            status: 'running',
          } as const;
          tools.set(block.id, tool);
          handlers.onEvent(tool);
        }
      }
    } else if (message.type === 'user') {
      const { content } = message.message;
      if (Array.isArray(content)) {
        for (const block of content) {
          const tool = block.type === 'tool_result' ? tools.get(block.tool_use_id) : undefined;
          if (tool && block.type === 'tool_result') {
            handlers.onEvent({
              ...tool,
              status: block.is_error ? 'failed' : 'done',
              output: textOf(block.content).slice(0, MAX_OUTPUT_CHARS),
            });
          }
        }
      }
    } else if (message.type === 'result') {
      // Running totals of the session so far, not of this request alone.
      const usage = { costUsd: message.total_cost_usd, models: message.modelUsage };
      if (message.subtype !== 'success') {
        return {
          usage,
          error: message.errors.join('\n') || message.subtype,
          outOfUsage: rejected,
          resetsAt: rejectedUntil,
        };
      }
      // The result names the messages this turn took in. One sent too late for
      // it gets a turn of its own, with its own result, so keep listening.
      for (const uuid of message.user_message_uuids ?? unanswered) {
        unanswered.delete(uuid);
      }
      if (unanswered.size > 0) {
        return undefined;
      }
      // With background work still running, Claude Code takes another turn by
      // itself when that work ends. The session stays open for it.
      if (backgroundTasks > 0) {
        handlers.onWatching();
        return undefined;
      }
      if (failure !== undefined) {
        return { usage, error: failure, outOfUsage: rejected, resetsAt: rejectedUntil };
      }
      if (message.stop_reason === 'refusal') {
        return { usage, error: 'Claude declined this request.' };
      }
      // A request that ends with nothing said and nothing done is not a reply.
      if (!replied && message.result.trim() === '') {
        return { usage, error: 'Claude Code finished without a reply.' };
      }
      return { usage };
    } else if (message.type === 'rate_limit_event') {
      const info = message.rate_limit_info;
      if (info.status === 'rejected') {
        rejected = true;
        rejectedUntil = info.resetsAt === undefined ? undefined : new Date(info.resetsAt * MS).toISOString();
      }
      if (info.rateLimitType !== undefined && info.utilization !== undefined) {
        const accountKey = params.account?.id ?? '';
        const limits = seenLimits.get(accountKey) ?? (new Map() as Limits);
        seenLimits.set(accountKey, limits);
        limits.set(info.rateLimitType, {
          name: LIMIT_NAMES[info.rateLimitType],
          // Reported as a share of the limit, from 0 to 1.
          usedPercent: Math.round(info.utilization <= 1 ? info.utilization * PERCENT : info.utilization),
          resetsAt: info.resetsAt === undefined ? undefined : new Date(info.resetsAt * MS).toISOString(),
        });
      }
    } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
      replied = true;
      handlers.onEvent({ kind: 'note', id: message.uuid, at: now(), text: 'Conversation compacted.' });
    } else if (message.type === 'system' && message.subtype === 'api_retry') {
      const status = message.error_status === null ? '' : ` (HTTP ${String(message.error_status)})`;
      // A provider that refuses an API key refuses it again; Claude Code would
      // retry for minutes. A signed-in account may recover by refreshing its sign-in.
      if (params.account?.api !== undefined && (message.error_status === 401 || message.error_status === 403)) {
        return { error: `The provider refused this account's API key${status}. Check the key in Accounts.` };
      }
      handlers.onEvent({
        kind: 'note',
        // One note per turn, updated with each retry.
        id: retryNoteId,
        at: now(),
        text: `The request failed${status}; retry ${String(message.attempt)} of ${String(message.max_retries)} in ${String(Math.round(message.retry_delay_ms / MS))} s.`,
      });
    } else if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
      backgroundTasks = message.tasks.filter((task) => task.ambient !== true).length;
    }
    return undefined;
  }

  async function consume(): Promise<TurnResult> {
    try {
      for await (const message of run) {
        const result = handle(message);
        if (result) {
          return result;
        }
      }
      return abort.signal.aborted ? {} : { error: 'Claude Code ended without a result.' };
    } catch (error) {
      if (abort.signal.aborted) {
        return {};
      }
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      finished();
    }
  }

  return {
    done: consume(),
    stop() {
      abort.abort();
    },
    steer: post,
  };
}
