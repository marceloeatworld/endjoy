// Recognizes a pasted token, key or password, so the message box can offer to
// keep it as a project secret instead of sending it to the agent.

export interface FoundSecret {
  // What it looks like, for "This looks like ...".
  kind: string;
  // A suggested secret name.
  name: string;
  // The part to keep: the value after NAME= for a labeled one.
  value: string;
}

const KNOWN: Array<{ pattern: RegExp; kind: string; name: string }> = [
  { pattern: /^(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,})$/u, kind: 'a GitHub token', name: 'GITHUB_TOKEN' },
  { pattern: /^glpat-[\w-]{20,}$/u, kind: 'a GitLab token', name: 'GITLAB_TOKEN' },
  { pattern: /^sk-ant-[\w-]{20,}$/u, kind: 'an Anthropic API key', name: 'ANTHROPIC_API_KEY' },
  { pattern: /^sk-(?:proj-)?[\w-]{20,}$/u, kind: 'an OpenAI-style API key', name: 'OPENAI_API_KEY' },
  { pattern: /^[rs]k_(?:live|test)_[A-Za-z0-9]{16,}$/u, kind: 'a Stripe key', name: 'STRIPE_SECRET_KEY' },
  { pattern: /^(?:AKIA|ASIA)[A-Z0-9]{16}$/u, kind: 'an AWS access key', name: 'AWS_ACCESS_KEY_ID' },
  { pattern: /^AIza[\w-]{35}$/u, kind: 'a Google API key', name: 'GOOGLE_API_KEY' },
  { pattern: /^xox[abpr]-[A-Za-z0-9-]{10,}$/u, kind: 'a Slack token', name: 'SLACK_TOKEN' },
  { pattern: /^-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----$/u, kind: 'a private key', name: 'PRIVATE_KEY' },
];

// NAME=value or NAME: value, where the name says it holds a secret.
const LABELED = /^([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PWD))\s*[:=]\s*["']?([^\s"']{4,})["']?$/u;

export function findSecret(pasted: string): FoundSecret | undefined {
  const text = pasted.trim();
  for (const known of KNOWN) {
    if (known.pattern.test(text)) {
      return { kind: known.kind, name: known.name, value: text };
    }
  }
  const labeled = LABELED.exec(text);
  if (labeled?.[1] !== undefined && labeled[2] !== undefined) {
    return { kind: `a value labeled ${labeled[1]}`, name: labeled[1], value: labeled[2] };
  }
  // A long random-looking string: no spaces, not a link or a path, and mixed
  // lower case, upper case and digits (so commit hashes and ids do not count).
  if (
    text.length >= 32 &&
    text.length <= 512 &&
    !/\s/u.test(text) &&
    !/^(?:https?:|\/|\.)/u.test(text) &&
    /[a-z]/u.test(text) &&
    /[A-Z]/u.test(text) &&
    /\d/u.test(text)
  ) {
    return { kind: 'a long random-looking string', name: 'SECRET', value: text };
  }
  return undefined;
}
