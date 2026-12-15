import { randomUUID } from 'node:crypto';

import type {
  Account,
  AgentId,
  AgentSettings,
  ConversationEvent,
  Question,
  Workflow,
} from '../shared/protocol.ts';
import type { WorkflowInput } from './conversations.ts';

// What every agent driver takes and gives back, whichever agent runs the turn.

// Tool output kept with the conversation. The agent itself still sees all of it.
export const MAX_OUTPUT_CHARS = 4000;

// Conversations one request may start through start_conversation. The agent is told.
export const MAX_CHILDREN = 15;

export interface TurnParams {
  cwd: string;
  text: string;
  // The agent's own session to continue, if the conversation already has one.
  sessionId: string | undefined;
  // Branch off `sessionId` instead of continuing it. Claude Code and Codex support this.
  forkSession: boolean;
  settings: AgentSettings;
  // The saved account to run on, or undefined for the agent's default sign-in.
  account: Account | undefined;
  // The project's instructions, or '' when it has none.
  instructions: string;
  // The instructions the session started with. Same as `instructions` for a new session.
  systemInstructions: string;
  // Shrink the session's history to a summary instead of sending a message.
  // `text` is then an optional note on what the summary must keep.
  compact: boolean;
  // True when this session has not been told the current instructions yet. Agents
  // without a separate channel for instructions get them with the message then.
  announceInstructions: boolean;
}

export interface TurnHandlers {
  onSessionId(sessionId: string): void;
  onDelta(text: string): void;
  onEvent(event: ConversationEvent): void;
  // The agent finished replying but keeps running: background work it started is not done.
  onWatching(): void;
  // The three below back the tools endjoy gives to an agent.
  // Resolves with one answer per question, or undefined when the user dismissed them.
  askUser(questions: Array<Question>, signal: AbortSignal): Promise<Array<string> | undefined>;
  suggestNextSteps(steps: Array<string>): void;
  nameConversation(title: string): void;
  // Starts a new conversation with a task and resolves with its final reply.
  startConversation(task: string, agent: AgentId | undefined, signal: AbortSignal): Promise<string>;
  // The project's other conversations, for messageConversation.
  listConversations(): Promise<Array<{ id: string; title: string; status: string; agent: AgentId }>>;
  // Sends a message to another conversation of the project and resolves with its reply.
  messageConversation(conversationId: string, text: string, signal: AbortSignal): Promise<string>;
  // The project's docs: Markdown notes that outlast a conversation.
  listDocs(): Promise<Array<string>>;
  readDoc(name: string): Promise<string>;
  // Resolves with the file name the doc was saved under.
  writeDoc(name: string, content: string): Promise<string>;
  // Starts a comment thread on some words of a doc, replies in one, or resolves one.
  // Resolves with what happened, for the agent.
  commentDoc(input: {
    name: string;
    text?: string | undefined;
    quote?: string | undefined;
    threadId?: string | undefined;
    resolve?: boolean | undefined;
  }): Promise<string>;
  // The project's workflows: saved instructions the user can run or schedule.
  listWorkflows(): Promise<Array<Workflow>>;
  // Creates a workflow, or replaces the one with `id`, once the user approves. Resolves with its id.
  saveWorkflow(input: Omit<WorkflowInput, 'projectId'>, signal: AbortSignal): Promise<string>;
  // Runs a workflow once the user approves. Resolves with the id of the conversation it started.
  runWorkflow(workflowId: string, signal: AbortSignal): Promise<string>;
  // The names of the project's secrets, and a command run with them in its environment.
  listSecrets(): Promise<Array<string>>;
  runWithSecrets(command: string, signal: AbortSignal): Promise<string>;
  // Puts a process the agent started on the project's Processes list.
  registerProcess(pid: number, command: string): Promise<void>;
  // Starts, or with restart starts again, a tool of the project. Resolves with how it went.
  startTool(slug: string, restart: boolean): Promise<string>;
  // Resolves true to allow the tool call, false to deny it.
  requestApproval(toolName: string, input: string, signal: AbortSignal): Promise<boolean>;
}

// How a request ended. `error` is set if it failed. `outOfUsage` marks a failure
// caused by a usage limit; `resetsAt` is when the limit lifts, if the agent says.
export interface TurnResult {
  error?: string;
  outOfUsage?: boolean;
  resetsAt?: string | undefined;
  // What the agent's session has used so far, where the agent reports it: an
  // estimated cost, and tokens per model by billing class.
  usage?: {
    costUsd: number;
    models: Record<
      string,
      {
        inputTokens: number;
        outputTokens: number;
        cacheReadInputTokens: number;
        cacheCreationInputTokens: number;
      }
    >;
  };
}

export interface Turn {
  // Resolves when the agent has finished this request.
  done: Promise<TurnResult>;
  stop(): void;
  // Hands the agent another message while it works. Missing on agents that can
  // only take a message once the current request has ended.
  steer?: (text: string) => void;
}

export function newId(): string {
  return randomUUID();
}

export function now(): string {
  return new Date().toISOString();
}
