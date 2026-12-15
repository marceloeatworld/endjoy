import type { Account, AgentId, AgentInfo, AgentOptions, AgentUsage, Choice } from '../shared/protocol.ts';
import { acpCommands, acpOptions, startAcpTurn } from './acp.ts';
import { claudeOptions, claudeSkills, claudeUsage, startClaudeTurn } from './claude.ts';
import { startCodexTurn } from './codex.ts';
import type { Turn, TurnHandlers, TurnParams } from './turn.ts';
import { codexOptions, codexSkillFiles, codexUsage } from './usage.ts';

// The agents endjoy can drive. Each is the vendor's own program, found on PATH,
// and uses the sign-in the user already did in a terminal.
const AGENTS: Array<{ id: AgentId; name: string; command: string }> = [
  { id: 'claude', name: 'Claude Code', command: 'claude' },
  { id: 'codex', name: 'Codex', command: 'codex' },
  { id: 'agy', name: 'Antigravity', command: 'agy' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode' },
];

export function listAgents(): Array<AgentInfo> {
  return AGENTS.map(({ id, name, command }) => ({ id, name, installed: Bun.which(command) !== null }));
}

// The models, effort levels and permission modes an agent offers, asked from the
// agent itself.
const askedOptions = new Map<AgentId, Promise<AgentOptions>>();

async function askOptions(agent: AgentId): Promise<AgentOptions> {
  switch (agent) {
    case 'claude':
      return claudeOptions();
    case 'agy':
      return acpOptions(agent, ['agy', 'acp']);
    case 'opencode':
      return acpOptions(agent, ['opencode', 'acp']);
    case 'codex':
      return codexOptions();
  }
}

// Each agent is asked once per run of the daemon. A failed attempt is not kept,
// so the next request tries again.
export async function agentOptions(agent: AgentId): Promise<AgentOptions> {
  let asked = askedOptions.get(agent);
  if (!asked) {
    asked = askOptions(agent);
    askedOptions.set(agent, asked);
    asked.catch(() => {
      askedOptions.delete(agent);
    });
  }
  return asked;
}

// The skills and commands an agent offers in a project folder. OpenCode lists
// its commands too, but over ACP it sends no reply to one (seen in 2.5.1), so
// none are offered for it.
export async function agentSkills(agent: AgentId, cwd: string): Promise<Array<Choice>> {
  if (agent === 'claude') {
    return claudeSkills(cwd);
  }
  if (agent === 'codex') {
    // A name found in several folders is offered once; Codex lists the closest first.
    const byName = new Map((await codexSkillFiles(cwd)).toReversed().map((skill) => [skill.name, skill]));
    return [...byName.values()].toReversed().map((skill) => ({
      id: skill.name,
      name: `/${skill.name}`,
      description: skill.description,
    }));
  }
  if (agent === 'agy') {
    return acpCommands(['agy', 'acp'], cwd);
  }
  return [];
}

// The account and usage limits of an agent, asked fresh each time.
// `account` is a saved account of that agent, or undefined for its default sign-in.
export async function agentUsage(agent: AgentId, account: Account | undefined): Promise<AgentUsage> {
  if (agent === 'claude') {
    return claudeUsage(account);
  }
  if (agent === 'codex') {
    return codexUsage(account);
  }
  return { agent, account: '', plan: '', limits: [], note: 'This agent does not report its usage.' };
}

// Whether the agent can branch off one of its own sessions. The others get a
// fork's earlier messages as text in a new session.
export function canForkSession(agent: AgentId): boolean {
  return agent === 'claude' || agent === 'codex';
}

export function startTurn(agent: AgentId, params: TurnParams, handlers: TurnHandlers): Turn {
  switch (agent) {
    case 'claude':
      return startClaudeTurn(params, handlers);
    case 'codex':
      return startCodexTurn(params, handlers);
    case 'agy':
      return startAcpTurn(['agy', 'acp'], params, handlers);
    case 'opencode':
      return startAcpTurn(['opencode', 'acp'], params, handlers);
  }
}
