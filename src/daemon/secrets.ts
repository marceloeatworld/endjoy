// Project secrets: named tokens, keys and passwords that stay on this computer.
// Agents get the names only. They ask endjoy to run a command with the secrets
// set as environment variables, and the output comes back with each value
// replaced by [NAME].

import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { SECRET_NAME } from '../shared/protocol.ts';
import { isMissing, writeFileWhole } from './store.ts';

const SecretSchema = z.object({
  name: z.string().regex(SECRET_NAME),
  value: z.string(),
  addedAt: z.string(),
  usedAt: z.string().optional(),
});
type Secret = z.infer<typeof SecretSchema>;
const SecretsFileSchema = z.array(SecretSchema);

// A command stops after this long; its output so far comes back.
const RUN_LIMIT_MS = 10 * 60_000;
// The most output handed back to the agent, from the end.
const MAX_OUTPUT_CHARS = 30_000;

function fileOf(dataDir: string, projectId: string): string {
  return join(dataDir, 'secrets', `${projectId}.json`);
}

export async function readSecrets(dataDir: string, projectId: string): Promise<Array<Secret>> {
  try {
    return SecretsFileSchema.parse(JSON.parse(await readFile(fileOf(dataDir, projectId), 'utf8')));
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
}

async function writeSecrets(dataDir: string, projectId: string, secrets: Array<Secret>): Promise<void> {
  // Only the user who runs endjoy can read the folder and the file.
  await mkdir(join(dataDir, 'secrets'), { recursive: true, mode: 0o700 });
  await writeFileWhole(fileOf(dataDir, projectId), `${JSON.stringify(secrets, null, 2)}\n`, 0o600);
}

// Adds a secret, or replaces the value of one with that name when `replace` is set.
export async function addSecret(
  dataDir: string,
  projectId: string,
  name: string,
  value: string,
  replace: boolean,
): Promise<void> {
  const secrets = await readSecrets(dataDir, projectId);
  const existing = secrets.find((secret) => secret.name === name);
  if (existing !== undefined && !replace) {
    throw new Error(`This project already has a secret called ${name}. Replace it, or pick another name.`);
  }
  const kept = secrets.filter((secret) => secret.name !== name);
  await writeSecrets(dataDir, projectId, [...kept, { name, value, addedAt: new Date().toISOString() }]);
}

export async function removeSecret(dataDir: string, projectId: string, name: string): Promise<void> {
  const secrets = await readSecrets(dataDir, projectId);
  await writeSecrets(
    dataDir,
    projectId,
    secrets.filter((secret) => secret.name !== name),
  );
}

export async function secretValue(dataDir: string, projectId: string, name: string): Promise<string> {
  const found = (await readSecrets(dataDir, projectId)).find((secret) => secret.name === name);
  if (found === undefined) {
    throw new Error(`This project has no secret called ${name}.`);
  }
  return found.value;
}

// Removing a project deletes its secrets.
export async function forgetSecrets(dataDir: string, projectId: string): Promise<void> {
  await rm(fileOf(dataDir, projectId), { force: true });
}

// Replaces each secret's value in the text, as written, in base64 and URL-encoded.
export function redact(text: string, secrets: Array<{ name: string; value: string }>): string {
  let out = text;
  // Longer values first, so one that contains another is hidden whole.
  for (const secret of secrets.toSorted((a, b) => b.value.length - a.value.length)) {
    const forms = new Set([
      secret.value,
      Buffer.from(secret.value).toString('base64'),
      Buffer.from(secret.value).toString('base64url'),
      encodeURIComponent(secret.value),
    ]);
    for (const form of forms) {
      if (form.length > 0) {
        out = out.replaceAll(form, `[${secret.name}]`);
      }
    }
  }
  return out;
}

// Runs a shell command in the folder with every project secret in its
// environment, and resolves with its output, redacted, and how it ended.
export async function runWithSecrets(
  dataDir: string,
  projectId: string,
  cwd: string,
  command: string,
  signal: AbortSignal,
): Promise<string> {
  const secrets = await readSecrets(dataDir, projectId);
  const child = Bun.spawn(['sh', '-c', command], {
    cwd,
    env: { ...process.env, ...Object.fromEntries(secrets.map((secret) => [secret.name, secret.value])) },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let stopped = '';
  const stop = (why: string) => {
    stopped = why;
    child.kill();
  };
  const timer = setTimeout(() => {
    stop(`Stopped after ${RUN_LIMIT_MS / 60_000} minutes.`);
  }, RUN_LIMIT_MS);
  const onAbort = () => {
    stop('Stopped.');
  };
  signal.addEventListener('abort', onAbort);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const used = new Date().toISOString();
    const named = secrets.filter((secret) => command.includes(secret.name));
    if (named.length > 0) {
      const marked = (await readSecrets(dataDir, projectId)).map((secret) =>
        named.some((each) => each.name === secret.name) ? { ...secret, usedAt: used } : secret,
      );
      await writeSecrets(dataDir, projectId, marked);
    }
    const output = redact(`${stdout}${stderr === '' ? '' : `\n${stderr}`}`.trim(), secrets);
    const tail = output.length > MAX_OUTPUT_CHARS ? `...\n${output.slice(-MAX_OUTPUT_CHARS)}` : output;
    return `${tail === '' ? '(no output)' : tail}\n${stopped === '' ? `Exit code ${code}.` : stopped}`;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}
