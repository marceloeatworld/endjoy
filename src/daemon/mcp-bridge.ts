import { z } from 'zod';

import { TOOL_SERVER, TOOLS } from './tools.ts';

// A minimal MCP server over standard input and output. An agent starts it as
// `<daemon> --mcp-bridge`; it lists endjoy's tools and forwards each call to the
// running daemon at ENDJOY_TOOL_URL, which knows the conversation the call is for.

const Request = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({
      protocolVersion: z.string().optional(),
      name: z.string().optional(),
      arguments: z.unknown().optional(),
    })
    .optional(),
});
const Forwarded = z.object({ text: z.string().optional(), error: z.string().optional() });

const METHOD_NOT_FOUND = -32_601;
const DEFAULT_PROTOCOL = '2025-06-18';

type Reply =
  | { protocolVersion: string; capabilities: { tools: object }; serverInfo: { name: string; version: string } }
  | { tools: Array<{ name: string; description: string; inputSchema: object }> }
  | { content: Array<{ type: 'text'; text: string }>; isError: boolean }
  | Record<string, never>;

async function forward(url: string, name: string, input: unknown): Promise<Reply> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, arguments: input }),
  });
  const answer = Forwarded.parse(await response.json());
  return {
    content: [{ type: 'text', text: answer.text ?? answer.error ?? 'No answer from endjoy.' }],
    isError: answer.text === undefined,
  };
}

async function answer(url: string, request: z.infer<typeof Request>): Promise<Reply | undefined> {
  switch (request.method) {
    case 'initialize':
      return {
        protocolVersion: request.params?.protocolVersion ?? DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: TOOL_SERVER, version: '0.0.0' },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return {
        tools: TOOLS.map((definition) => ({
          name: definition.name,
          description: definition.description,
          inputSchema: z.toJSONSchema(definition.input),
        })),
      };
    case 'tools/call':
      return forward(url, request.params?.name ?? '', request.params?.arguments);
    default:
      return undefined;
  }
}

export async function runBridge(): Promise<void> {
  const url = process.env['ENDJOY_TOOL_URL'] ?? '';
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of Bun.stdin.stream()) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() === '') {
        continue;
      }
      const request = Request.parse(JSON.parse(line));
      // Messages without an id are notifications and take no reply.
      if (request.id === undefined) {
        continue;
      }
      const result = await answer(url, request);
      const reply = result
        ? { jsonrpc: '2.0', id: request.id, result }
        : { jsonrpc: '2.0', id: request.id, error: { code: METHOD_NOT_FOUND, message: 'Unknown method.' } };
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  }
}
