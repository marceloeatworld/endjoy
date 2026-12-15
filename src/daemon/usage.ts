import { z } from 'zod';

import type { Account, AgentOptions, AgentUsage } from '../shared/protocol.ts';
import { accountEnv } from './accounts.ts';

// Reads Codex's account and usage limits from `codex app-server`, without
// starting a conversation. Asking costs nothing and works even when the
// account is out of usage.

// The requests this file sends, and the notification that follows the first.
interface Request {
  id?: number;
  method: string;
  params?:
    | { clientInfo: { name: string; title: string; version: string }; capabilities: null }
    | { refreshToken: boolean }
    | { cwds: Array<string> }
    | Record<string, never>;
}

const TIMEOUT_MS = 15_000;
const MINUTES_5_HOURS = 300;
const MINUTES_WEEK = 10_080;

const Window = z
  .object({
    usedPercent: z.number(),
    windowDurationMins: z.number().nullable(),
    resetsAt: z.number().nullable(),
  })
  .nullable();
const Reply = z.object({
  id: z.number().optional(),
  result: z
    .object({
      account: z
        .object({
          type: z.string(),
          email: z.string().nullish(),
          planType: z.string().nullish(),
        })
        .nullish(),
      rateLimits: z.object({ primary: Window, secondary: Window }).nullish(),
    })
    .optional(),
  error: z.object({ message: z.string() }).optional(),
});

function windowName(minutes: number | null): string {
  if (minutes === MINUTES_5_HOURS) {
    return '5 hours';
  }
  if (minutes === MINUTES_WEEK) {
    return 'Weekly';
  }
  return minutes === null ? 'Limit' : `${minutes} minutes`;
}

export async function codexUsage(saved: Account | undefined): Promise<AgentUsage> {
  const child = Bun.spawn(['codex', 'app-server'], {
    env: accountEnv(saved),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const usage: AgentUsage = { agent: 'codex', accountId: saved?.id, account: '', plan: '', limits: [], note: '' };
  const timer = setTimeout(() => {
    usage.note = 'Codex did not answer in time.';
    child.kill();
  }, TIMEOUT_MS);
  const send = (message: Request) => {
    void child.stdin.write(`${JSON.stringify(message)}\n`);
    void child.stdin.flush();
  };
  send({
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'endjoy', title: 'endjoy', version: '0.0.0' }, capabilities: null },
  });
  send({ method: 'initialized' });
  send({ id: 2, method: 'account/read', params: { refreshToken: false } });
  send({ id: 3, method: 'account/rateLimits/read' });

  const decoder = new TextDecoder();
  let buffered = '';
  let answered = 0;
  for await (const chunk of child.stdout) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) {
      const reply = Reply.safeParse(JSON.parse(line || '{}')).data;
      if (reply?.id !== 2 && reply?.id !== 3) {
        continue;
      }
      answered += 1;
      if (reply.error) {
        usage.note = reply.error.message;
      }
      const account = reply.result?.account;
      if (account) {
        usage.account = account.email ?? (account.type === 'apiKey' ? 'API key' : account.type);
        usage.plan = account.planType ?? '';
      }
      const limits = reply.result?.rateLimits;
      for (const window of [limits?.primary, limits?.secondary]) {
        if (window) {
          usage.limits.push({
            name: windowName(window.windowDurationMins),
            usedPercent: Math.round(window.usedPercent),
            resetsAt: window.resetsAt === null ? undefined : new Date(window.resetsAt * 1000).toISOString(),
          });
        }
      }
    }
    if (answered === 2) {
      break;
    }
  }
  clearTimeout(timer);
  child.kill();
  if (usage.account === '' && usage.note === '') {
    usage.note = 'Codex is not signed in.';
  }
  return usage;
}

// How Codex may act, as the three presets its own interface offers. Each one is
// an approval policy plus a sandbox, sent with every turn.
export const CODEX_MODES = [
  {
    id: 'read-only',
    name: 'Read only',
    description: 'Read files and answer. Ask before editing or running anything that changes the machine.',
  },
  {
    id: 'auto',
    name: 'Auto',
    description: 'Edit files and run commands in the project. Ask before going outside it or using the network.',
  },
  {
    id: 'full-access',
    name: 'Full access',
    description: 'Edit anything and use the network without asking. Use only in an isolated environment you trust.',
  },
];

// Starts `codex app-server`, sends it one request after the handshake, and
// returns the result checked against `shape`. Nothing is spent.
async function askCodexServer<T>(
  method: string,
  params: Request['params'],
  shape: z.ZodType<T>,
  account?: Account,
): Promise<T> {
  const child = Bun.spawn(['codex', 'app-server'], {
    env: accountEnv(account),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const timer = setTimeout(() => {
    child.kill();
  }, TIMEOUT_MS);
  const send = (message: Request) => {
    void child.stdin.write(`${JSON.stringify(message)}\n`);
    void child.stdin.flush();
  };
  send({
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'endjoy', title: 'endjoy', version: '0.0.0' }, capabilities: null },
  });
  send({ method: 'initialized' });
  send({ id: 2, method, params });

  const decoder = new TextDecoder();
  let buffered = '';
  let reply: z.infer<typeof Answer> | undefined;
  try {
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      reply = lines.map((line) => Answer.safeParse(JSON.parse(line || '{}')).data).find((parsed) => parsed?.id === 2);
      if (reply) {
        break;
      }
    }
  } finally {
    clearTimeout(timer);
    child.kill();
  }
  if (reply?.error) {
    throw new Error(reply.error.message);
  }
  if (reply === undefined) {
    throw new Error(`Codex did not answer ${method}.`);
  }
  return shape.parse(reply.result);
}

const Answer = z.object({
  id: z.number().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});

const ModelList = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      description: z.string(),
      hidden: z.boolean(),
      supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string(), description: z.string() })),
      serviceTiers: z.array(z.object({ id: z.string(), name: z.string(), description: z.string() })).default([]),
    }),
  ),
});

// The models Codex offers, asked from `codex app-server`, with the effort levels
// any of them supports.
export async function codexOptions(): Promise<AgentOptions> {
  const models = (await askCodexServer('model/list', {}, ModelList)).data.filter((model) => !model.hidden);
  const efforts = [
    ...new Set(models.flatMap((model) => model.supportedReasoningEfforts.map((effort) => effort.reasoningEffort))),
  ];
  // Codex calls speeds service tiers. One id can cost differently per model, so
  // the first description found for it is kept.
  const speeds = new Map(models.flatMap((model) => model.serviceTiers).toReversed().map((tier) => [tier.id, tier]));
  return {
    agent: 'codex',
    models: models.map((model) => ({
      id: model.id,
      name: model.displayName,
      description: model.description,
      speeds: model.serviceTiers.map((tier) => tier.id),
    })),
    efforts: efforts.map((id) => ({ id, name: id, description: '' })),
    modes: CODEX_MODES,
    speeds: [...speeds.values()].toReversed(),
  };
}

const SkillList = z.object({
  data: z.array(
    z.object({
      skills: z.array(
        z.object({
          name: z.string(),
          description: z.string(),
          shortDescription: z.string().optional(),
          path: z.string(),
          enabled: z.boolean(),
        }),
      ),
    }),
  ),
});

// The skills Codex offers in a project folder, with the file each one lives in.
export async function codexSkillFiles(cwd: string): Promise<Array<{ name: string; description: string; path: string }>> {
  const answer = await askCodexServer('skills/list', { cwds: [cwd] }, SkillList);
  return answer.data
    .flatMap((entry) => entry.skills)
    .filter((skill) => skill.enabled)
    .map((skill) => ({ name: skill.name, description: skill.shortDescription ?? skill.description, path: skill.path }));
}
