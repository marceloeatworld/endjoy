// Messages exchanged between the daemon and its clients over one WebSocket.
// Each shape is a schema, so what crosses the socket or comes back from disk is
// checked, and the TypeScript types are derived from the same definitions.
import { z } from 'zod';

export const DAEMON_PORT = 4517;

// How many things one message can mention with @.
const MAX_MENTIONS = 8;

// Ids end up in file paths, so anything but these characters is refused.
const Id = z.string().regex(/^[a-z0-9-]+$/);

export const AgentIdSchema = z.enum(['claude', 'codex', 'agy', 'opencode']);
export type AgentId = z.infer<typeof AgentIdSchema>;

const AgentInfoSchema = z.object({ id: AgentIdSchema, name: z.string(), installed: z.boolean() });
export type AgentInfo = z.infer<typeof AgentInfoSchema>;

// A file the user added to a message. The daemon keeps it and hands agents its path.
// `note` is set for something the user mentioned with @ that is not a file on
// disk (a doc, a workflow, another conversation): the text the agent is given.
const AttachmentSchema = z.object({ name: z.string(), path: z.string(), note: z.string().optional() });
export type Attachment = z.infer<typeof AttachmentSchema>;

// Something of the project the user points an agent at by typing @ in a message.
const MentionSchema = z.object({
  kind: z.enum(['doc', 'file', 'workflow', 'conversation']),
  // A doc or file name, or the id of a workflow or conversation.
  ref: z.string(),
  label: z.string(),
});
export type Mention = z.infer<typeof MentionSchema>;

// What the user picked for one agent. A missing field means: the agent's own default.
const AgentSettingsSchema = z.object({
  model: z.string().optional(),
  effort: z.string().optional(),
  mode: z.string().optional(),
  // A speed the model offers, such as Fast. Missing means Standard.
  speed: z.string().optional(),
});
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;

const ChoiceSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  // For a model: the ids of the speeds it offers beyond Standard.
  speeds: z.array(z.string()).optional(),
});
export type Choice = z.infer<typeof ChoiceSchema>;

// The choices an agent offers, asked from the agent itself. Empty lists mean
// endjoy cannot set that option for this agent yet.
const AgentOptionsSchema = z.object({
  agent: AgentIdSchema,
  models: z.array(ChoiceSchema),
  efforts: z.array(ChoiceSchema),
  modes: z.array(ChoiceSchema),
  // Speeds beyond Standard that some of the models offer.
  speeds: z.array(ChoiceSchema).default([]),
});
export type AgentOptions = z.infer<typeof AgentOptionsSchema>;

// The account an agent is signed in with and how much of each limit is used,
// as the agent itself reports it. `note` says why something is missing.
const AgentUsageSchema = z.object({
  agent: AgentIdSchema,
  account: z.string(),
  plan: z.string(),
  // The saved account asked about. Left out for the sign-in the agent uses by default.
  accountId: Id.optional(),
  limits: z.array(
    z.object({
      name: z.string(),
      usedPercent: z.number(),
      // When the limit resets, if the agent says.
      resetsAt: z.string().optional(),
    }),
  ),
  note: z.string(),
});
export type AgentUsage = z.infer<typeof AgentUsageSchema>;

// Agents that can run on one of several saved accounts. Each account is a config
// folder of its own, so its sign-in and its sessions stay apart from the others.
export const AccountAgentSchema = z.enum(['claude', 'codex']);
export type AccountAgent = z.infer<typeof AccountAgentSchema>;

export const AccountSchema = z.object({
  id: Id,
  agent: AccountAgentSchema,
  label: z.string().min(1).max(60),
  // The agent's config folder for this account: CLAUDE_CONFIG_DIR or CODEX_HOME.
  dir: z.string(),
  // Claude Code on an API key instead of a sign-in: a provider that speaks the
  // Anthropic API, such as DeepSeek. The key stays in a file in `dir`.
  api: z.object({ baseUrl: z.string(), model: z.string().max(200).optional() }).optional(),
});
export type Account = z.infer<typeof AccountSchema>;

export const ProjectSchema = z.object({
  id: Id,
  name: z.string(),
  path: z.string(),
  addedAt: z.string(),
  // The saved account each agent uses for new sessions in this project. An agent
  // left out uses its default sign-in.
  accounts: z.partialRecord(AgentIdSchema, Id).default({}),
  // When an account hits a usage limit: move the conversation to another account
  // of the agent that has usage left, or wait for the limit to lift.
  onLimit: z.enum(['move', 'wait']).default('move'),
  // Docs, files and folders pinned to the top of Files, in the order pinned.
  pins: z
    .array(z.object({ doc: z.boolean(), path: z.string(), dir: z.boolean().default(false) }))
    .max(200)
    .default([]),
});
export type Project = z.infer<typeof ProjectSchema>;
export type Pin = Project['pins'][number];

export const MAX_AGENTS_AT_ONCE = 30;
export const MAX_PRESETS = 50;
export const MAX_PRESET_NAME = 60;
const PresetNameSchema = z.string().trim().min(1).max(MAX_PRESET_NAME);
// A saved choice of agent with its model, effort and permission mode.
const PresetSchema = z.object({
  id: Id,
  name: PresetNameSchema,
  agent: AgentIdSchema,
  settings: AgentSettingsSchema,
});
export type Preset = z.infer<typeof PresetSchema>;
// Do not disturb with no set end.
export const QUIET_FOREVER = 'until-turned-off';
const QuietUntilSchema = z.union([z.iso.datetime(), z.literal(QUIET_FOREVER)]);

const SettingsSchema = z.object({
  agentsAtOnce: z.number().int().min(0).max(MAX_AGENTS_AT_ONCE).default(0),
  presets: z.array(PresetSchema).max(MAX_PRESETS).default([]),
  // Do not disturb, on every device: chimes and notifications pause until this
  // time, or until turned off. A time in the past means off.
  quietUntil: QuietUntilSchema.optional(),
});
export type Settings = z.infer<typeof SettingsSchema>;
export { SettingsSchema };

const ConversationStatusSchema = z.enum([
  'ready',
  // Its message waits for a free place: endjoy runs a limited number of agents at once.
  'waiting',
  'working',
  // The agent has replied, but something it started still runs. It reports back when that ends.
  'watching',
  'needs-input',
  // The agent's account hit a usage limit. The request is sent again when the limit lifts.
  'out-of-usage',
  'stopped',
  'failed',
]);
export type ConversationStatus = z.infer<typeof ConversationStatusSchema>;

// A project secret's name: capital letters, digits and underscores, such as GITHUB_TOKEN.
export const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/u;
const SecretNameSchema = z.string().max(100).regex(SECRET_NAME, 'Use capital letters, digits and underscores, such as GITHUB_TOKEN.');
const SecretInfoSchema = z.object({ name: z.string(), addedAt: z.string(), usedAt: z.string().optional() });
export type SecretInfo = z.infer<typeof SecretInfoSchema>;

// A Claude Code or Codex conversation found in the agent's own folders that
// ran in a project, and not yet in endjoy.
export const PastConversationSchema = z.object({
  agent: z.enum(['claude', 'codex']),
  sessionId: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  messages: z.number(),
});
export type PastConversation = z.infer<typeof PastConversationSchema>;

// A sticky note: on some words of a reply (eventId and quote), on a whole
// conversation (conversationId only), or free (neither).
export const NoteSchema = z.object({
  id: z.string(),
  conversationId: z.string().optional(),
  eventId: z.string().optional(),
  quote: z.string().optional(),
  text: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

// A short colored tag the user puts on a conversation.
export const LABEL_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'] as const;
const LabelSchema = z.object({
  text: z.string().trim().min(1).max(80),
  color: z.enum(LABEL_COLORS),
});
export type Label = z.infer<typeof LabelSchema>;

export const ConversationSchema = z.object({
  id: Id,
  projectId: Id,
  title: z.string(),
  // True once the user renamed it; the agent's own titles no longer replace it.
  renamed: z.boolean().optional(),
  label: LabelSchema.optional(),
  // The agent that answers in this conversation.
  agent: AgentIdSchema.default('claude'),
  status: ConversationStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  // Written by earlier versions, which knew one agent per conversation.
  sessionId: z.string().optional(),
  // Each agent that worked here keeps its own session. `seen` counts the events
  // the agent knows about, so it can be told what others did since. `fork`
  // means: branch off this session on first use instead of continuing it.
  sessions: z
    .partialRecord(
      AgentIdSchema,
      z.object({
        id: z.string(),
        seen: z.number(),
        fork: z.boolean(),
        // The project instructions this session was last told, to tell it again when they change.
        instructions: z.string().optional(),
        // The instructions in this session's system prompt. They stay as they were when it started.
        systemInstructions: z.string().optional(),
        // The saved account this session was started on. Its history lives in that
        // account's folder, so the session keeps it. Left out: the default sign-in.
        account: Id.optional(),
      }),
    )
    .default({}),
  // The model, effort and permission mode last used here, per agent.
  settings: z.partialRecord(AgentIdSchema, AgentSettingsSchema).default({}),
  // Follow-ups the agent proposed with its last reply. Selecting one sends it.
  suggestions: z.array(z.string()).default([]),
  // When an out-of-usage conversation tries again by itself, if the agent gave a reset time.
  resumeAt: z.string().optional(),
  // Hidden from the list until this moment, unless the agent needs the user first.
  snoozedUntil: z.string().optional(),
  completed: z.boolean().default(false),
  pinned: z.boolean().default(false),
  // The agent replied or failed and nobody has looked at the conversation since.
  unread: z.boolean().default(false),
  // Set on a fork until its first message is sent.
  forkSession: z.boolean().default(false),
  forkedFrom: z.object({ id: Id, title: z.string() }).optional(),
  // The Claude Code or Codex session this conversation was imported from.
  importedFrom: z.string().optional(),
  // The worktree this conversation works in. Left out, it works in the project folder.
  worktree: z.string().optional(),
  // Set when an agent in another conversation started this one to hand it a task.
  parent: z.object({ id: Id, title: z.string() }).optional(),
  // Follow-ups sent while the agent works. They go one at a time, each after
  // the turn before it ends.
  queue: z
    .array(
      z.object({
        id: Id,
        text: z.string(),
        agent: AgentIdSchema.optional(),
        settings: AgentSettingsSchema.optional(),
        attachments: z.array(AttachmentSchema).optional(),
        // Held until this other conversation of the project finishes its turn.
        after: z.object({ conversationId: Id, title: z.string() }).optional(),
      }),
    )
    .default([]),
});
export type Conversation = z.infer<typeof ConversationSchema>;

const QuestionSchema = z.object({ question: z.string(), options: z.array(z.string()) });
export type Question = z.infer<typeof QuestionSchema>;

// One entry of a conversation. An event that arrives with an id already in the
// list replaces the earlier one (a tool finishing, an approval being answered).
export const ConversationEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user'),
    id: z.string(),
    at: z.string(),
    text: z.string(),
    attachments: z.array(AttachmentSchema).optional(),
  }),
  z.object({
    kind: z.literal('assistant'),
    id: z.string(),
    at: z.string(),
    text: z.string(),
    agent: AgentIdSchema.optional(),
  }),
  // What the agent noted about its progress between two steps. Not part of its reply.
  z.object({ kind: z.literal('note'), id: z.string(), at: z.string(), text: z.string() }),
  z.object({
    kind: z.literal('tool'),
    id: z.string(),
    at: z.string(),
    name: z.string(),
    input: z.string(),
    status: z.enum(['running', 'done', 'failed']),
    output: z.string().optional(),
  }),
  z.object({
    kind: z.literal('approval'),
    id: Id,
    at: z.string(),
    toolName: z.string(),
    input: z.string(),
    decision: z.enum(['pending', 'allowed', 'denied']),
  }),
  z.object({ kind: z.literal('error'), id: z.string(), at: z.string(), message: z.string() }),
  // Questions the agent put to the user. `answers` holds one entry per question
  // once answered; `dismissed` means the user set them aside without answering.
  z.object({
    kind: z.literal('question'),
    id: Id,
    at: z.string(),
    questions: z.array(QuestionSchema),
    answers: z.array(z.string()).optional(),
    dismissed: z.boolean().optional(),
  }),
]);
export type ConversationEvent = z.infer<typeof ConversationEventSchema>;

const FileEntrySchema = z.object({ name: z.string(), dir: z.boolean() });
export type FileEntry = z.infer<typeof FileEntrySchema>;

// A project file open in the editor. `mtime` is when it last changed on disk, in
// milliseconds; saving sends it back so a change made elsewhere is not overwritten.
const OpenFileSchema = z.object({
  projectId: Id,
  // True for a doc, false for a file of the project folder.
  doc: z.boolean(),
  path: z.string(),
  content: z.string(),
  mtime: z.number(),
  // An image, shown as a picture; its content is empty.
  image: z.boolean().optional(),
  // For an image or an HTML page: where the daemon serves it, as a path such as
  // /preview/<token>/<path>, to show it.
  preview: z.string().optional(),
});
export type OpenFile = z.infer<typeof OpenFileSchema>;

// A comment thread on some words of a doc. It is kept beside the doc, not in
// it, and follows its words by their text: when they are gone it keeps them.
export const MAX_COMMENT = 10_000;
export const MAX_QUOTE = 2000;
const DocCommentSchema = z.object({
  id: Id,
  // "You", or the name of the agent that wrote it.
  author: z.string(),
  text: z.string().min(1).max(MAX_COMMENT),
  at: z.string(),
});
export const ThreadSchema = z.object({
  id: Id,
  quote: z.string().min(1).max(MAX_QUOTE),
  resolved: z.boolean(),
  comments: z.array(DocCommentSchema),
  // The conversation each agent asked to answer here works in, so asking the
  // same agent again continues it.
  conversations: z.record(z.string(), Id).default({}),
  // The last time an agent was asked to answer.
  asked: z.object({ agent: AgentIdSchema, conversationId: Id, at: z.string() }).optional(),
});
export type Thread = z.infer<typeof ThreadSchema>;

// The largest file that can be dropped into a project, held under the
// daemon's 32 MB message limit once in base64.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_UPLOAD_BASE64 = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4;

// A line of a project file or doc that holds the text searched for.
const FoundLineSchema = z.object({ doc: z.boolean(), path: z.string(), line: z.number(), text: z.string() });
export type FoundLine = z.infer<typeof FoundLineSchema>;

// The git state of a project folder. `repo` is false when the folder is not in a repository.
const GitStatusSchema = z.object({
  projectId: Id,
  repo: z.boolean(),
  branch: z.string(),
  // Every local branch, for switching.
  branches: z.array(z.string()),
  // Worktrees of this project: separate copies on their own branch, kept under
  // `.worktrees/` in the project folder. Named after their branch.
  worktrees: z.array(z.string()),
  // The remote branch this one follows, or '' when it follows none yet.
  upstream: z.string(),
  // Commits here that the remote lacks, and commits there that are missing here,
  // as of the last time git talked to the remote.
  ahead: z.number(),
  behind: z.number(),
  changes: z.array(
    z.object({ path: z.string(), kind: z.enum(['new', 'modified', 'deleted', 'renamed']) }),
  ),
  // The latest commits of the current branch, newest first.
  commits: z.array(
    z.object({ hash: z.string(), subject: z.string(), author: z.string(), at: z.string() }),
  ),
});
export type GitStatus = z.infer<typeof GitStatusSchema>;

// One file's uncommitted changes, or with `commit` set, everything one commit changed.
const GitDiffSchema = z.object({
  projectId: Id,
  path: z.string(),
  diff: z.string(),
  commit: z.object({ hash: z.string(), subject: z.string() }).optional(),
});
export type GitDiff = z.infer<typeof GitDiffSchema>;

const EverySchema = z.object({
  every: z.number().int().min(1).max(999),
  unit: z.enum(['minutes', 'hours', 'days']),
});
export type Every = z.infer<typeof EverySchema>;
const ScheduleSchema = z.union([
  EverySchema,
  // A 5-field cron expression or a nickname such as @daily, read in an IANA time
  // zone (the daemon's own when left out).
  z.object({ cron: z.string().min(1).max(200), timeZone: z.string().max(100).optional() }),
  // Runs once at this time, then not again.
  z.object({ at: z.iso.datetime() }),
]);
export type Schedule = z.infer<typeof ScheduleSchema>;

// Saved instructions that start a conversation, on request, on a schedule or once at a set time.
export const MAX_COLLECTION = 60;
export const WorkflowSchema = z.object({
  id: Id,
  projectId: Id,
  title: z.string().max(500),
  instructions: z.string().min(1).max(100_000),
  // Leave out to use the first agent installed on this computer.
  agent: AgentIdSchema.optional(),
  // The model, effort, mode and speed for that agent, as a preset sets them.
  settings: AgentSettingsSchema.optional(),
  schedule: ScheduleSchema.optional(),
  // The one collection the workflow is filed under, if any.
  collection: z.string().max(MAX_COLLECTION).optional(),
  pinned: z.boolean().optional(),
  // An archived workflow is hidden from the list and does not run on its schedule.
  archived: z.boolean().optional(),
  // When a scheduled workflow runs next. A repeating run missed while the daemon was off is
  // skipped; a missed one-time run starts when the daemon is back.
  nextRunAt: z.string().optional(),
  lastRunAt: z.string().optional(),
  // The conversation of the latest run. A workflow does not start again while it works.
  lastConversationId: Id.optional(),
  // Who saved it ('computer', or the id of a paired device) and a code over
  // what it does, made with a key only the daemon reads, so a change made
  // outside endjoy shows.
  seal: z.object({ by: z.string(), mac: z.string() }).optional(),
  // Set by the daemon, never stored: endjoy cannot vouch for the workflow (it
  // changed outside endjoy, or the device that saved it was removed), so it
  // does not run until confirmed on the computer.
  review: z.boolean().optional(),
});
export type Workflow = z.infer<typeof WorkflowSchema>;

// A long-running process an agent started and registered, such as a dev server.
const ProcessSchema = z.object({
  id: Id,
  projectId: Id,
  conversationId: Id,
  pid: z.number(),
  command: z.string(),
  startedAt: z.string(),
  alive: z.boolean(),
  // Where it listens, as addresses a browser on this computer can open.
  addresses: z.array(z.string()),
  // The file its output goes to, when it was started with output sent to a file.
  log: z.string().optional(),
});
export type ProcessInfo = z.infer<typeof ProcessSchema>;

// A tool an agent built in the project: a folder under endjoy-tools.
const ToolSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  color: z.string().optional(),
  // page: no server, endjoy serves its page. broken: it cannot open, see message.
  state: z.enum(['page', 'stopped', 'starting', 'running', 'failed', 'broken']),
  // Why it stopped or cannot open, with the end of its output.
  message: z.string().optional(),
  // A running server, as an address a browser on this computer can open.
  address: z.string().optional(),
  // A page-only tool: where the daemon serves its page, as /preview/<token>/<path>.
  page: z.string().optional(),
});
export type ToolInfo = z.infer<typeof ToolSchema>;

// The end of a process's output file.
const ProcessOutputSchema = z.object({ processId: Id, path: z.string(), text: z.string(), truncated: z.boolean() });
export type ProcessOutput = z.infer<typeof ProcessOutputSchema>;

// Another device allowed to connect to this computer's daemon.
// What a paired device may do. full: everything a remote device can. limited:
// also, but agent approvals, permission modes and tools stay on the computer.
// view: read conversations, files, docs and workflows, change nothing.
export const AccessSchema = z.enum(['full', 'limited', 'view']);
export type Access = z.infer<typeof AccessSchema>;

const DeviceSchema = z.object({
  id: Id,
  name: z.string(),
  access: AccessSchema,
  pairedAt: z.string(),
  lastSeenAt: z.string().optional(),
});
export type Device = z.infer<typeof DeviceSchema>;

// What the owner sees about remote access. `addresses` is empty while the
// daemon only listens on this computer.
const RemoteAccessSchema = z.object({
  addresses: z.array(z.string()),
  devices: z.array(DeviceSchema),
  // A code another device can pair with, while one is active.
  pairing: z.object({ code: z.string(), expiresAt: z.string() }).optional(),
});
export type RemoteAccess = z.infer<typeof RemoteAccessSchema>;

export const ClientMessageSchema = z.discriminatedUnion('type', [
  // With `create`, makes the folder first; the folder above it must exist.
  z.object({ type: z.literal('projects.add'), path: z.string(), create: z.boolean().optional() }),
  z.object({ type: z.literal('projects.remove'), projectId: Id }),
  // Folders that complete a path being typed, for adding a project.
  z.object({ type: z.literal('folders.suggest'), path: z.string().max(4096) }),
  z.object({ type: z.literal('conversations.list'), projectId: Id }),
  z.object({
    type: z.literal('conversation.start'),
    projectId: Id,
    agent: AgentIdSchema,
    text: z.string(),
    settings: AgentSettingsSchema.optional(),
    attachments: z.array(AttachmentSchema).optional(),
    mentions: z.array(MentionSchema).max(MAX_MENTIONS).optional(),
    // Work in this worktree, creating it (and its branch) first if it does not exist.
    worktree: z.string().optional(),
  }),
  z.object({ type: z.literal('conversation.open'), projectId: Id, conversationId: Id }),
  z.object({
    type: z.literal('conversation.send'),
    projectId: Id,
    conversationId: Id,
    text: z.string(),
    // Set to hand this message to another agent than the conversation's current one.
    agent: AgentIdSchema.optional(),
    settings: AgentSettingsSchema.optional(),
    // While the agent works: hand the message over right away instead of queueing it.
    now: z.boolean().optional(),
    // Hold the message until this other conversation of the project finishes its turn.
    after: Id.optional(),
    attachments: z.array(AttachmentSchema).optional(),
    mentions: z.array(MentionSchema).max(MAX_MENTIONS).optional(),
  }),
  // `data` is the file's bytes in base64.
  z.object({ type: z.literal('attachment.upload'), projectId: Id, name: z.string(), data: z.string() }),
  z.object({ type: z.literal('agent.options'), agent: AgentIdSchema }),
  z.object({ type: z.literal('agent.usage'), agent: AgentIdSchema, accountId: Id.optional() }),
  // Without `path`, endjoy makes a new empty config folder; with it, an existing
  // folder (such as ~/.claude-personal) is used as it is.
  z.object({
    type: z.literal('account.add'),
    agent: AccountAgentSchema,
    label: z.string().min(1).max(60),
    path: z.string().optional(),
    // An API key account (Claude Code only). Only from this computer.
    api: z
      .object({
        baseUrl: z.string().trim().min(1).max(500),
        key: z.string().trim().min(1).max(1000),
        model: z.string().trim().max(200).optional(),
      })
      .optional(),
  }),
  // Forgets the account. Its folder stays on disk.
  z.object({ type: z.literal('account.remove'), accountId: Id }),
  // Runs the agent's sign-in for a saved account; account.signin reports its progress.
  z.object({ type: z.literal('account.signin'), accountId: Id }),
  // The code the sign-in page showed, for a sign-in that waits for one.
  z.object({ type: z.literal('account.signin.code'), accountId: Id, code: z.string().trim().min(1).max(2000) }),
  z.object({ type: z.literal('account.signin.cancel'), accountId: Id }),
  // Asks which saved accounts are signed in; accounts.status answers.
  z.object({ type: z.literal('accounts.status') }),
  // Sets the account an agent uses for new sessions in a project. null: the default sign-in.
  z.object({
    type: z.literal('project.account'),
    projectId: Id,
    agent: AccountAgentSchema,
    accountId: Id.nullable(),
  }),
  z.object({ type: z.literal('project.onLimit'), projectId: Id, onLimit: z.enum(['move', 'wait']) }),
  // The skills (slash commands) an agent offers in a project.
  z.object({ type: z.literal('agent.skills'), projectId: Id, agent: AgentIdSchema }),
  // Finds docs, files, workflows and conversations of a project by name, for the @ picker.
  z.object({ type: z.literal('mention.search'), projectId: Id, query: z.string() }),
  z.object({ type: z.literal('workflows.list'), projectId: Id }),
  // Without an id this creates a workflow; with one it replaces that workflow.
  z.object({
    type: z.literal('workflow.save'),
    projectId: Id,
    id: Id.optional(),
    title: z.string().max(500),
    instructions: z.string().min(1).max(100_000),
    agent: AgentIdSchema.optional(),
    settings: AgentSettingsSchema.optional(),
    schedule: ScheduleSchema.optional(),
    // An empty string takes the workflow out of its collection.
    collection: z.string().trim().max(MAX_COLLECTION).optional(),
  }),
  z.object({ type: z.literal('workflow.remove'), projectId: Id, workflowId: Id }),
  z.object({
    type: z.literal('workflow.update'),
    projectId: Id,
    workflowId: Id,
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  }),
  // The copy runs on demand, so a schedule never runs twice as often.
  z.object({ type: z.literal('workflow.duplicate'), projectId: Id, workflowId: Id }),
  // Saves a workflow that needs review again as this computer's own. Only from this computer.
  z.object({ type: z.literal('workflow.confirm'), projectId: Id, workflowId: Id }),
  // With an agent, this run only uses it (and these settings) instead of the workflow's own.
  z.object({
    type: z.literal('workflow.run'),
    projectId: Id,
    workflowId: Id,
    agent: AgentIdSchema.optional(),
    settings: AgentSettingsSchema.optional(),
  }),
  z.object({ type: z.literal('processes.list'), projectId: Id }),
  z.object({ type: z.literal('tools.list'), projectId: Id }),
  // Starts a tool's server if it has one; tool.seen keeps it from the idle stop while shown.
  z.object({ type: z.literal('tool.start'), projectId: Id, slug: z.string(), restart: z.boolean().optional() }),
  z.object({ type: z.literal('tool.stop'), projectId: Id, slug: z.string() }),
  z.object({ type: z.literal('tool.seen'), projectId: Id, slug: z.string() }),
  z.object({ type: z.literal('tool.output'), projectId: Id, slug: z.string() }),
  // A paired device asks to see one of the project's processes' addresses.
  z.object({ type: z.literal('preview.open'), projectId: Id, address: z.string().max(200) }),
  z.object({ type: z.literal('process.stop'), projectId: Id, processId: Id }),
  z.object({ type: z.literal('process.output'), projectId: Id, processId: Id }),
  // Remote access can only be managed from the computer the daemon runs on.
  z.object({ type: z.literal('remote.read') }),
  z.object({ type: z.literal('remote.pair') }),
  z.object({ type: z.literal('remote.remove'), deviceId: Id }),
  z.object({ type: z.literal('remote.access'), deviceId: Id, access: AccessSchema }),
  z.object({ type: z.literal('git.status'), projectId: Id }),
  z.object({ type: z.literal('git.diff'), projectId: Id, path: z.string() }),
  z.object({ type: z.literal('git.show'), projectId: Id, hash: z.string().regex(/^[0-9a-f]{7,64}$/) }),
  // Removes a worktree's folder. Git refuses while it holds uncommitted changes. The branch stays.
  z.object({ type: z.literal('worktree.remove'), projectId: Id, name: z.string() }),
  // Merges a worktree's committed work into the project folder's branch.
  z.object({ type: z.literal('worktree.merge'), projectId: Id, name: z.string() }),
  // Pull only fast-forwards and push never forces: neither can discard commits.
  z.object({ type: z.literal('git.pull'), projectId: Id }),
  z.object({ type: z.literal('git.push'), projectId: Id }),
  // Switches to a branch, or creates it first when `create` is true.
  z.object({ type: z.literal('git.switch'), projectId: Id, branch: z.string(), create: z.boolean() }),
  // File paths are relative to the project folder; '' is the folder itself.
  // `doc` selects the project's docs instead of its folder.
  z.object({ type: z.literal('files.list'), projectId: Id, doc: z.boolean(), path: z.string() }),
  z.object({ type: z.literal('files.read'), projectId: Id, doc: z.boolean(), path: z.string() }),
  // A doc's comment threads; start one on some words, reply, resolve or reopen.
  z.object({ type: z.literal('doc.comments'), projectId: Id, path: z.string() }),
  z.object({
    type: z.literal('doc.comment'),
    projectId: Id,
    path: z.string(),
    quote: z.string().trim().min(1).max(MAX_QUOTE),
    text: z.string().trim().min(1).max(MAX_COMMENT),
  }),
  z.object({
    type: z.literal('doc.reply'),
    projectId: Id,
    path: z.string(),
    threadId: Id,
    text: z.string().trim().min(1).max(MAX_COMMENT),
  }),
  z.object({ type: z.literal('doc.resolve'), projectId: Id, path: z.string(), threadId: Id, resolved: z.boolean() }),
  // Has an agent answer in a thread: the one given, or the agent that wrote
  // there last, or the first one installed.
  z.object({
    type: z.literal('doc.ask'),
    projectId: Id,
    path: z.string(),
    threadId: Id,
    agent: AgentIdSchema.optional(),
  }),
  // The earlier versions of a doc, and the content of one.
  z.object({ type: z.literal('doc.versions'), projectId: Id, path: z.string() }),
  z.object({ type: z.literal('doc.version'), projectId: Id, path: z.string(), id: z.string() }),
  // Finds text, without case, in the docs and the project files.
  z.object({ type: z.literal('files.find'), projectId: Id, query: z.string().trim().min(1).max(200) }),
  z.object({
    type: z.literal('files.write'),
    projectId: Id,
    doc: z.boolean(),
    path: z.string(),
    content: z.string(),
    // Leave out to create a new file. It must not exist yet.
    mtime: z.number().optional(),
  }),
  // Files and folders of the docs or the project folder. None replaces what exists.
  z.object({
    type: z.literal('files.create'),
    projectId: Id,
    doc: z.boolean(),
    folder: z.string(),
    name: z.string(),
    kind: z.enum(['file', 'folder']),
  }),
  z.object({ type: z.literal('files.rename'), projectId: Id, doc: z.boolean(), path: z.string(), name: z.string() }),
  z.object({ type: z.literal('files.duplicate'), projectId: Id, doc: z.boolean(), path: z.string() }),
  // Moves a file or folder into another folder of its tree, '' for the top.
  z.object({ type: z.literal('files.move'), projectId: Id, doc: z.boolean(), path: z.string(), folder: z.string() }),
  z.object({ type: z.literal('docs.archive'), projectId: Id, path: z.string(), archived: z.boolean() }),
  // Asks for docs.meta.
  z.object({ type: z.literal('docs.meta'), projectId: Id }),
  // Archived docs whose name or text holds the query, case ignored.
  z.object({ type: z.literal('docs.archived.search'), projectId: Id, query: z.string().max(200) }),
  z.object({
    type: z.literal('files.pin'),
    projectId: Id,
    doc: z.boolean(),
    path: z.string(),
    dir: z.boolean(),
    pinned: z.boolean(),
  }),
  // On this computer only: opens a file in the app the system picks for it, or
  // shows it (or a folder) in the file manager.
  z.object({
    type: z.literal('files.reveal'),
    projectId: Id,
    doc: z.boolean(),
    path: z.string(),
    how: z.enum(['open', 'show']),
  }),
  // A file dropped in from the computer; `data` is its bytes in base64.
  z.object({
    type: z.literal('files.upload'),
    projectId: Id,
    folder: z.string(),
    name: z.string(),
    data: z.string().max(MAX_UPLOAD_BASE64),
  }),
  z.object({ type: z.literal('files.delete'), projectId: Id, doc: z.boolean(), path: z.string() }),
  z.object({ type: z.literal('conversation.stop'), conversationId: Id }),
  // Deletes a conversation for good: its messages, files, notes and pin.
  z.object({ type: z.literal('conversation.delete'), projectId: Id, conversationId: Id }),
  // Sends the last user message again, after a stop, a failure or a usage limit.
  z.object({
    type: z.literal('conversation.retry'),
    projectId: Id,
    conversationId: Id,
    // Set to send the last message again with another agent or other settings.
    agent: AgentIdSchema.optional(),
    settings: AgentSettingsSchema.optional(),
  }),
  z.object({
    type: z.literal('conversation.update'),
    projectId: Id,
    conversationId: Id,
    completed: z.boolean().optional(),
    pinned: z.boolean().optional(),
    unread: z.boolean().optional(),
    // A new title from the user.
    title: z.string().trim().min(1).max(100).optional(),
    // A label to put on, or null to take it off.
    label: LabelSchema.nullable().optional(),
    // An ISO time to snooze until, or null to bring the conversation back now.
    snoozedUntil: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal('conversation.fork'), projectId: Id, conversationId: Id }),
  // Starts a waiting conversation now, past the limit of agents at once.
  z.object({ type: z.literal('conversation.startNow'), projectId: Id, conversationId: Id }),
  // How many agents may work at once across all projects; 0 for no limit.
  z.object({ type: z.literal('settings.update'), agentsAtOnce: z.number().int().min(0).max(MAX_AGENTS_AT_ONCE) }),
  z.object({ type: z.literal('notes.list'), projectId: Id }),
  // Past Claude Code and Codex conversations of the project, and importing some.
  z.object({ type: z.literal('imports.find'), projectId: Id }),
  z.object({
    type: z.literal('imports.run'),
    projectId: Id,
    sessionIds: z.array(z.string()).min(1).max(1000),
    completed: z.boolean(),
  }),
  z.object({
    type: z.literal('note.save'),
    projectId: Id,
    // Set to change the text of an existing note.
    id: z.string().optional(),
    conversationId: Id.optional(),
    eventId: z.string().optional(),
    quote: z.string().max(5000).optional(),
    text: z.string().trim().min(1).max(10_000),
  }),
  z.object({ type: z.literal('note.remove'), projectId: Id, id: z.string() }),
  // Project secrets. Their names reach any client; values are added, shown and
  // removed only on the computer endjoy runs on.
  z.object({ type: z.literal('secrets.list'), projectId: Id }),
  z.object({
    type: z.literal('secret.add'),
    projectId: Id,
    name: SecretNameSchema,
    value: z.string().min(4, 'A secret has at least 4 characters.').max(20_000),
    // Set to give an existing secret this new value.
    replace: z.boolean().optional(),
  }),
  z.object({ type: z.literal('secret.remove'), projectId: Id, name: SecretNameSchema }),
  z.object({ type: z.literal('secret.reveal'), projectId: Id, name: SecretNameSchema }),
  // Turns Do not disturb on until a time (or until turned off), or off with null.
  z.object({ type: z.literal('quiet.set'), until: QuietUntilSchema.nullable() }),
  // Saving under the name of an existing preset replaces it.
  z.object({
    type: z.literal('preset.save'),
    name: PresetNameSchema,
    agent: AgentIdSchema,
    settings: AgentSettingsSchema,
  }),
  z.object({ type: z.literal('preset.remove'), presetId: Id }),
  // Moves a conversation from the project folder into a worktree, creating it if needed.
  z.object({ type: z.literal('conversation.worktree'), projectId: Id, conversationId: Id, name: z.string().min(1) }),
  // Shrinks the current agent's session to a summary. `note` says what it must keep.
  z.object({
    type: z.literal('conversation.compact'),
    projectId: Id,
    conversationId: Id,
    note: z.string().max(2000).optional(),
  }),
  z.object({ type: z.literal('queue.remove'), projectId: Id, conversationId: Id, queuedId: Id }),
  // Changes a queued message's text, or moves it one place earlier in the queue.
  z.object({
    type: z.literal('queue.edit'),
    projectId: Id,
    conversationId: Id,
    queuedId: Id,
    text: z.string().min(1).optional(),
    moveUp: z.boolean().optional(),
  }),
  z.object({ type: z.literal('approval.answer'), approvalId: Id, allow: z.boolean() }),
  // `answers` has one entry per question. Leave it out to dismiss the questions.
  z.object({
    type: z.literal('question.answer'),
    questionId: Id,
    answers: z.array(z.string()).optional(),
  }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

// `projects` is sent on connect and after every change, to all clients, and so is
// `conversations`. `conversation.event` and `conversation.delta` also go to all
// clients; each client keeps the ones for the conversation it has open.
// `error` and `conversation.opened` go only to the client that asked.
export const ServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('projects'), projects: z.array(ProjectSchema) }),
  // Sent once on connect: the agents this computer can run.
  z.object({ type: z.literal('agents'), agents: z.array(AgentInfoSchema) }),
  // Sent on connect and after every change, to all clients.
  z.object({ type: z.literal('accounts'), accounts: z.array(AccountSchema) }),
  z.object({
    type: z.literal('account.signin'),
    accountId: Id,
    state: z.enum(['waiting', 'done', 'failed']),
    url: z.string().optional(),
    code: z.string().optional(),
    wantsCode: z.boolean().optional(),
    message: z.string().optional(),
  }),
  z.object({ type: z.literal('accounts.status'), signedIn: z.record(z.string(), z.boolean()) }),
  z.object({ type: z.literal('error'), message: z.string() }),
  z.object({ type: z.literal('agent.options'), options: AgentOptionsSchema }),
  z.object({ type: z.literal('agent.usage'), usage: AgentUsageSchema }),
  z.object({
    type: z.literal('agent.skills'),
    projectId: Id,
    agent: AgentIdSchema,
    skills: z.array(ChoiceSchema),
  }),
  z.object({
    type: z.literal('mention.results'),
    projectId: Id,
    query: z.string(),
    items: z.array(MentionSchema),
  }),
  z.object({ type: z.literal('attachment.saved'), attachment: AttachmentSchema }),
  // A file or folder was renamed or deleted: what was open from it closes,
  // or follows it to `to`.
  z.object({
    type: z.literal('files.moved'),
    projectId: Id,
    doc: z.boolean(),
    from: z.string(),
    to: z.string().optional(),
  }),
  z.object({
    type: z.literal('docs.archived.found'),
    projectId: Id,
    query: z.string(),
    paths: z.array(z.string()),
  }),
  // The archived docs and every doc folder of a project.
  z.object({
    type: z.literal('docs.meta'),
    projectId: Id,
    archived: z.array(z.string()),
    folders: z.array(z.string()),
  }),
  z.object({
    type: z.literal('files.listed'),
    projectId: Id,
    doc: z.boolean(),
    path: z.string(),
    entries: z.array(FileEntrySchema),
  }),
  z.object({ type: z.literal('files.opened'), file: OpenFileSchema }),
  z.object({
    type: z.literal('doc.versions'),
    projectId: Id,
    path: z.string(),
    versions: z.array(z.object({ id: z.string(), at: z.string() })),
  }),
  z.object({ type: z.literal('doc.version'), projectId: Id, path: z.string(), id: z.string(), content: z.string() }),
  z.object({ type: z.literal('doc.comments'), projectId: Id, path: z.string(), threads: z.array(ThreadSchema) }),
  // `more` is true when the search stopped at its limit.
  z.object({
    type: z.literal('files.found'),
    projectId: Id,
    query: z.string(),
    lines: z.array(FoundLineSchema),
    more: z.boolean(),
  }),
  z.object({ type: z.literal('workflows'), projectId: Id, workflows: z.array(WorkflowSchema) }),
  z.object({ type: z.literal('processes'), projectId: Id, processes: z.array(ProcessSchema) }),
  z.object({ type: z.literal('tools'), projectId: Id, tools: z.array(ToolSchema) }),
  // What a tool's server printed in its latest run, the last 16 KB of it.
  z.object({ type: z.literal('tool.output'), projectId: Id, slug: z.string(), text: z.string() }),
  // Where a device opens a preview: this port on the daemon's address, first with the key.
  z.object({ type: z.literal('preview.opened'), address: z.string(), port: z.number(), key: z.string() }),
  z.object({ type: z.literal('settings'), settings: SettingsSchema }),
  z.object({ type: z.literal('secrets'), projectId: Id, secrets: z.array(SecretInfoSchema) }),
  z.object({ type: z.literal('notes'), projectId: Id, notes: z.array(NoteSchema) }),
  z.object({
    type: z.literal('imports'),
    projectId: Id,
    found: z.array(PastConversationSchema),
    // Set after an import: how many conversations it added.
    imported: z.number().optional(),
  }),
  z.object({ type: z.literal('secret.value'), projectId: Id, name: z.string(), value: z.string() }),
  z.object({ type: z.literal('process.output'), output: ProcessOutputSchema }),
  z.object({ type: z.literal('remote'), remote: RemoteAccessSchema }),
  // What this connection may do: 'computer' for a client on the daemon's computer.
  z.object({
    type: z.literal('access'),
    access: z.union([AccessSchema, z.literal('computer')]),
    // The home folder of the computer endjoy runs on, to start typing a path from.
    home: z.string().optional(),
  }),
  z.object({
    type: z.literal('folders.suggested'),
    path: z.string(),
    folders: z.array(z.string()),
    // Whether the typed path is a folder, or else could be made: its parent is one.
    exists: z.boolean(),
    canCreate: z.boolean(),
  }),
  z.object({ type: z.literal('git.status'), status: GitStatusSchema }),
  z.object({ type: z.literal('git.diff'), diff: GitDiffSchema }),
  z.object({
    type: z.literal('conversations'),
    projectId: Id,
    conversations: z.array(ConversationSchema),
  }),
  z.object({
    type: z.literal('conversation.opened'),
    conversation: ConversationSchema,
    events: z.array(ConversationEventSchema),
  }),
  z.object({
    type: z.literal('conversation.event'),
    conversationId: Id,
    event: ConversationEventSchema,
  }),
  // A piece of the reply being written. Not stored: the full text arrives as an event.
  z.object({ type: z.literal('conversation.delta'), conversationId: Id, text: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

// Parses text received over the socket. Returns undefined for anything that is
// not valid JSON of the expected shape.
export function parseMessage<T>(schema: z.ZodType<T>, raw: string): T | undefined {
  try {
    const result = schema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
