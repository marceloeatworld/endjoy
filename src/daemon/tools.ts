import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { AgentIdSchema, MAX_COMMENT, MAX_QUOTE } from '../shared/protocol.ts';
import type { Schedule } from '../shared/protocol.ts';
import { isInstructionsDoc } from './files.ts';
import { TOOL_MANIFEST, TOOLS_FOLDER } from './projectTools.ts';
import { MAX_CHILDREN, newId } from './turn.ts';
import type { TurnHandlers } from './turn.ts';

// The tools endjoy adds to an agent's session, so the agent can talk to the user
// through the app instead of only through its reply text.

export const TOOL_SERVER = 'endjoy';
const MAX_QUESTIONS = 10;
const MAX_STEPS = 3;
const MAX_TITLE_CHARS = 100;

// Told to the agent with its instructions, so it knows when to use the tools.
export const TOOL_GUIDE = `You are working inside endjoy, an app where the user follows your work from a list of conversations.
- When you need a decision from the user before you can go on, call the ${TOOL_SERVER} tool ask_user instead of asking in your reply, and wait for the answer.
- When useful follow-ups exist, call suggest_next_steps with up to ${MAX_STEPS} short instructions the user could send next. Call it before you write your final reply, so the reply is the last thing in your turn.
- In your first reply of a conversation, call name_conversation with a title of three to six words.
- When you start something that keeps running, such as a development server, start it in the background with its output sent to a log file outside the project (for example \`> /tmp/dev-server.log 2>&1 &\`), then call register_process with its PID and the command, so the user can open it, read its output and stop it.
- When the user asks you to save, update or look up lasting knowledge such as a plan, a decision or notes, use the docs tools: list_docs, read_doc and write_doc. Docs outlast this conversation and other agents can read them.
- When the user asks you to hand a piece of work to another conversation or another agent, call start_conversation. It does not see this conversation, so put everything it needs into the task.
- When the user asks you to save a repeatable task, schedule one, or run a saved one, use list_workflows, save_workflow and run_workflow.
- When the user asks you to tell or ask something of a conversation that already exists, find it with list_conversations and call message_conversation.
- When a command needs a token, key or password the user keeps as a project secret, call list_secrets for their names and run the command with run_with_secrets, using the secret as an environment variable such as "$GITHUB_TOKEN". You never see the values; do not ask the user to paste them.
- When the user asks for a tool, a small app of their own, build it in ${TOOLS_FOLDER}/<slug>/ as start_tool describes, then call start_tool and fix what it reports until it runs.`;

const AskUserInput = z.object({
  questions: z
    .array(z.object({ question: z.string(), options: z.array(z.string()).default([]) }))
    .min(1)
    .max(MAX_QUESTIONS),
});
const NextStepsInput = z.object({ steps: z.array(z.string()).min(1).max(MAX_STEPS) });
const TitleInput = z.object({ title: z.string().min(1).max(MAX_TITLE_CHARS) });
const DocNameInput = z.object({ name: z.string().min(1) });
const DocWriteInput = z.object({ name: z.string().min(1), content: z.string() });
const DocCommentInput = z.object({
  name: z.string().min(1),
  text: z.string().trim().min(1).max(MAX_COMMENT).optional(),
  quote: z.string().trim().min(1).max(MAX_QUOTE).optional(),
  threadId: z.string().optional(),
  resolve: z.boolean().optional(),
});
const NoInput = z.object({});
const ProcessInput = z.object({ pid: z.number().int().positive(), command: z.string().min(1) });
const ToolInput = z.object({ slug: z.string().min(1), restart: z.boolean().default(false) });
const WorkflowSaveInput = z.object({
  // Leave out to create a workflow; give an id from list_workflows to replace one.
  id: z.string().optional(),
  title: z.string().max(500),
  instructions: z.string().min(1).max(100_000),
  agent: AgentIdSchema.optional(),
  // Give at most one way to schedule it; give none to run only on demand.
  every: z.number().int().min(1).max(999).optional(),
  unit: z.enum(['minutes', 'hours', 'days']).optional(),
  cron: z.string().min(1).max(200).optional(),
  time_zone: z.string().max(100).optional(),
  run_at: z.iso.datetime({ offset: true }).optional(),
});
const WorkflowRunInput = z.object({ id: z.string().min(1) });
const SecretCommandInput = z.object({ command: z.string().min(1).max(20_000) });
const MessageInput = z.object({ conversation_id: z.string().min(1), message: z.string().min(1) });
const StartInput = z.object({
  task: z.string().min(1),
  // Leave out to use the same agent as this conversation.
  agent: AgentIdSchema.optional(),
});

interface ToolContext {
  handlers: TurnHandlers;
  signal: AbortSignal;
}

// The schedule a save_workflow call asks for, or undefined for on demand.
function scheduleOf(input: z.infer<typeof WorkflowSaveInput>): Schedule | undefined {
  const kinds = [input.every !== undefined || input.unit !== undefined, input.cron !== undefined, input.run_at !== undefined];
  if (kinds.filter(Boolean).length > 1) {
    throw new Error('Give only one of every and unit, cron, or run_at.');
  }
  if (input.cron !== undefined) {
    return input.time_zone === undefined ? { cron: input.cron } : { cron: input.cron, timeZone: input.time_zone };
  }
  if (input.run_at !== undefined) {
    return { at: new Date(input.run_at).toISOString() };
  }
  if (input.every === undefined && input.unit === undefined) {
    return undefined;
  }
  if (input.every === undefined || input.unit === undefined) {
    throw new Error('Give both every and unit.');
  }
  return { every: input.every, unit: input.unit };
}

function describeSchedule(schedule: Schedule | undefined): string {
  if (!schedule) {
    return 'on demand';
  }
  if ('every' in schedule) {
    return `every ${schedule.every} ${schedule.unit}`;
  }
  if ('cron' in schedule) {
    return `cron ${schedule.cron}${schedule.timeZone === undefined ? '' : ` in ${schedule.timeZone}`}`;
  }
  return `once at ${schedule.at}`;
}

// Each tool: what the agent is told about it, the input it takes, and what it
// does. `run` gets the input as the agent sent it and checks it itself.
export const TOOLS = [
  {
    name: 'ask_user',
    description:
      'Ask the user one or more questions and wait for the answers. Give options when the choices are known; the user can always answer in their own words.',
    input: AskUserInput,
    run: async ({ handlers, signal }: ToolContext, raw: unknown): Promise<string> => {
      const { questions } = AskUserInput.parse(raw);
      const answers = await handlers.askUser(questions, signal);
      if (!answers) {
        return 'The user set these questions aside without answering. Continue as you think best.';
      }
      return questions
        .map((item, index) => `${item.question}\nAnswer: ${answers[index] ?? ''}`)
        .join('\n\n');
    },
  },
  {
    name: 'suggest_next_steps',
    description: 'Offer the user short follow-up instructions they can send with one click.',
    input: NextStepsInput,
    run: async ({ handlers }: ToolContext, raw: unknown): Promise<string> => {
      handlers.suggestNextSteps(NextStepsInput.parse(raw).steps);
      return 'Shown to the user under your reply. If your reply is already written, end your turn now and do not repeat it.';
    },
  },
  {
    name: 'name_conversation',
    description: 'Give this conversation a short title.',
    input: TitleInput,
    run: async ({ handlers }: ToolContext, raw: unknown): Promise<string> => {
      handlers.nameConversation(TitleInput.parse(raw).title);
      return 'Title set. Carry on; do not mention the title.';
    },
  },
  {
    name: 'list_docs',
    description: "List the names of this project's docs. A doc in a folder is named with its folder, such as Research/Interviews.md.",
    input: NoInput,
    run: async ({ handlers }: ToolContext): Promise<string> => {
      const names = await handlers.listDocs();
      return names.length === 0 ? 'This project has no docs yet.' : names.join('\n');
    },
  },
  {
    name: 'read_doc',
    description: 'Read one of the project docs by name, with its open comment threads.',
    input: DocNameInput,
    run: async ({ handlers }: ToolContext, raw: unknown): Promise<string> =>
      handlers.readDoc(DocNameInput.parse(raw).name),
  },
  {
    name: 'write_doc',
    description:
      'Create a project doc or replace its whole content, in Markdown. What it held before is kept as an earlier version. Name it with folders, such as Research/Interviews, to keep it in a folder.',
    input: DocWriteInput,
    run: async ({ handlers, signal }: ToolContext, raw: unknown): Promise<string> => {
      const { name, content } = DocWriteInput.parse(raw);
      // The instructions doc reaches every agent of the project, so the user approves each change.
      if (
        isInstructionsDoc(name) &&
        !(await handlers.requestApproval('write_doc', JSON.stringify({ name, content }, null, 2), signal))
      ) {
        return 'The user did not approve this change to the project instructions. The doc is unchanged.';
      }
      return `Saved as ${await handlers.writeDoc(name, content)}.`;
    },
  },
  {
    name: 'comment_doc',
    description:
      'Comment on a project doc without changing it. To start a thread, give the exact words commented on as quote, and text. To reply in a thread, give its threadId and text. To resolve a thread, give its threadId and resolve: true (or false to reopen).',
    input: DocCommentInput,
    run: async ({ handlers }: ToolContext, raw: unknown): Promise<string> =>
      handlers.commentDoc(DocCommentInput.parse(raw)),
  },
  {
    name: 'list_secrets',
    description:
      "List the names of this project's secrets: tokens, keys and passwords the user keeps in endjoy. You get names only; use them with run_with_secrets.",
    input: NoInput,
    run: async ({ handlers }: ToolContext): Promise<string> => {
      const names = await handlers.listSecrets();
      return names.length === 0
        ? 'This project has no secrets. The user can add them in endjoy, under Settings, Secrets.'
        : names.join('\n');
    },
  },
  {
    name: 'run_with_secrets',
    description:
      'Run a shell command in the project folder with every project secret set as an environment variable of the same name, for example gh secret set GITHUB_TOKEN --body "$GITHUB_TOKEN". The output comes back with each secret value, also in base64 or URL-encoded form, replaced by [NAME]. A command stops after 10 minutes.',
    input: SecretCommandInput,
    run: async ({ handlers, signal }: ToolContext, raw: unknown): Promise<string> =>
      handlers.runWithSecrets(SecretCommandInput.parse(raw).command, signal),
  },
  {
    name: 'register_process',
    description:
      'Tell endjoy about a long-running process you started in the background, such as a development server. Give its PID and the command line.',
    input: ProcessInput,
    run: async ({ handlers }: ToolContext, raw: unknown): Promise<string> => {
      const { pid, command } = ProcessInput.parse(raw);
      await handlers.registerProcess(pid, command);
      return 'Registered. The user can open and stop it from Processes.';
    },
  },
  {
    name: 'start_tool',
    description: `Start a tool you built or changed in this project, and get whether it runs or why it stopped. A tool is a small app for the user: a folder ${TOOLS_FOLDER}/<slug>/ (slug in lowercase letters, numbers and dashes) holding ${TOOL_MANIFEST} with "name", "description", optional "color" ("#rrggbb"), "page" (default index.html) and optional "server": the command and its arguments as a list, such as ["node", "server.js"], run in that folder. Without a server, endjoy serves the page itself. A server must listen on 127.0.0.1 at the port in the PORT variable, and serve the page at /. Put packages and data inside the tool's folder. endjoy, not you, starts and stops tool servers; pass restart: true after changing one. The user opens tools from the Tools section.`,
    input: ToolInput,
    run: async ({ handlers }: ToolContext, raw: unknown): Promise<string> => {
      const { slug, restart } = ToolInput.parse(raw);
      return handlers.startTool(slug, restart);
    },
  },
  {
    name: 'start_conversation',
    description:
      `Hand a self-contained task to a new conversation in this project and wait for its final reply. The new conversation knows nothing of this one. Optional agent: claude, codex, agy or opencode; the user is asked to approve an agent other than your own. One request of the user can start at most ${MAX_CHILDREN} conversations.`,
    input: StartInput,
    run: async ({ handlers, signal }: ToolContext, raw: unknown): Promise<string> => {
      const { task, agent } = StartInput.parse(raw);
      return handlers.startConversation(task, agent, signal);
    },
  },
  {
    name: 'list_workflows',
    description:
      "List this project's workflows: saved instructions that start a new conversation when run, on demand or on a schedule.",
    input: NoInput,
    run: async ({ handlers }: ToolContext): Promise<string> => {
      const workflows = await handlers.listWorkflows();
      if (workflows.length === 0) {
        return 'This project has no workflows yet.';
      }
      return workflows
        .map((workflow) => {
          const schedule = describeSchedule(workflow.schedule);
          return `${workflow.id}  ${workflow.title || '(untitled)'}  (${schedule}, agent ${workflow.agent ?? 'default'})\n${workflow.instructions}`;
        })
        .join('\n\n');
    },
  },
  {
    name: 'save_workflow',
    description:
      'Save instructions as a workflow the user can run again. Schedule it with at most one of: every plus unit (every N minutes, hours or days), cron (5 fields such as "0 9 * * 1-5", with an optional IANA time_zone), or run_at (one ISO time, with offset). Give an id to replace an existing one. The user approves each save.',
    input: WorkflowSaveInput,
    run: async ({ handlers, signal }: ToolContext, raw: unknown): Promise<string> => {
      const input = WorkflowSaveInput.parse(raw);
      const id = await handlers.saveWorkflow(
        {
          id: input.id,
          title: input.title,
          instructions: input.instructions,
          agent: input.agent,
          schedule: scheduleOf(input),
        },
        signal,
      );
      return `Saved as workflow ${id}.`;
    },
  },
  {
    name: 'run_workflow',
    description:
      'Run a workflow now, by its id from list_workflows. It starts a new conversation and does not wait for it. The user approves each run.',
    input: WorkflowRunInput,
    run: async ({ handlers, signal }: ToolContext, raw: unknown): Promise<string> => {
      const conversationId = await handlers.runWorkflow(WorkflowRunInput.parse(raw).id, signal);
      return `Started conversation ${conversationId}. Use message_conversation to ask it for its result later.`;
    },
  },
  {
    name: 'list_conversations',
    description: "List this project's other conversations: id, title, status and agent, most recent first.",
    input: NoInput,
    run: async ({ handlers }: ToolContext): Promise<string> => {
      const others = await handlers.listConversations();
      return others.length === 0
        ? 'This project has no other conversations.'
        : others.map((other) => `${other.id}  ${other.title}  (${other.status}, ${other.agent})`).join('\n');
    },
  },
  {
    name: 'message_conversation',
    description:
      'Send a message to another conversation of this project and wait for its reply. It reads the message with what it already knows. The user approves each message first. If it is working, the message waits in its queue.',
    input: MessageInput,
    run: async ({ handlers, signal }: ToolContext, raw: unknown): Promise<string> => {
      const input = MessageInput.parse(raw);
      return handlers.messageConversation(input.conversation_id, input.message, signal);
    },
  },
];

// Agents name a tool of this server in their own way, such as mcp_endjoy_ask_user.
// True when a tool title an agent reports is one of endjoy's own tools.
export function isOwnTool(title: string): boolean {
  return TOOLS.some((definition) => title.includes(`${TOOL_SERVER}_${definition.name}`));
}

// Without this Claude Code lists the tools by name only and has to look each one up first.
const ALWAYS_LOADED = { alwaysLoad: true };

// How the user's project instructions are handed to an agent.
export function instructionsNote(instructions: string): string {
  return instructions.trim() === ''
    ? ''
    : `The user's standing instructions for this project. Follow them in every reply:\n${instructions.trim()}`;
}

// Told with a message to a session whose system prompt holds earlier instructions.
export function changedInstructionsNote(instructions: string): string {
  return instructions.trim() === ''
    ? "The user removed this project's standing instructions. The earlier ones no longer apply."
    : `The user changed this project's standing instructions. These replace the earlier ones:\n${instructions.trim()}`;
}

// The tool server for Claude Code, which runs it inside the daemon's own process.
export function claudeToolServer(handlers: TurnHandlers, signal: AbortSignal) {
  return createSdkMcpServer({
    name: TOOL_SERVER,
    tools: TOOLS.map((definition) =>
      tool(
        definition.name,
        definition.description,
        definition.input.shape,
        async (input) => ({
          content: [{ type: 'text' as const, text: await definition.run({ handlers, signal }, input) }],
        }),
        ALWAYS_LOADED,
      ),
    ),
  });
}

// Other agents start a small bridge program (mcp-bridge.ts) that forwards each
// tool call to the daemon over HTTP. A running turn is found by a one-time token.
const sessions = new Map<string, ToolContext>();
let baseUrl = '';

export function setToolBaseUrl(url: string): void {
  baseUrl = url;
}

// Opens the tools for one turn. Returns how an agent launches the bridge for it,
// in the shape the Agent Client Protocol uses, and how to close it again.
export function openToolSession(handlers: TurnHandlers, signal: AbortSignal) {
  const token = newId();
  sessions.set(token, { handlers, signal });
  return {
    server: {
      name: TOOL_SERVER,
      command: process.execPath,
      args: [Bun.main, '--mcp-bridge'],
      env: [{ name: 'ENDJOY_TOOL_URL', value: `${baseUrl}/tools/${token}` }],
    },
    close: () => {
      sessions.delete(token);
    },
  };
}

const CallSchema = z.object({ name: z.string(), arguments: z.unknown() });

// Answers a tool call the bridge forwarded. Returns undefined for an unknown token.
export async function callTool(token: string, body: unknown): Promise<string | undefined> {
  const context = sessions.get(token);
  if (!context) {
    return undefined;
  }
  const call = CallSchema.parse(body);
  const definition = TOOLS.find((candidate) => candidate.name === call.name);
  if (!definition) {
    throw new Error(`endjoy has no tool named ${call.name}.`);
  }
  return definition.run(context, call.arguments);
}
