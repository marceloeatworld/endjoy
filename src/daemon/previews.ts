import { randomBytes, timingSafeEqual } from 'node:crypto';

import type { Server, ServerWebSocket } from 'bun';

// A preview proxy nobody used for this long stops.
const IDLE_MS = 30 * 60_000;
// The key a preview's first address carries, swapped at once for a cookie.
const KEY_PARAM = 'endjoy_preview';

// One WebSocket of a previewed page, such as a dev server's live reload.
interface Pipe {
  path: string;
  protocol: string | undefined;
  upstream: WebSocket | undefined;
  waiting: Array<string | ArrayBuffer>;
}

// Where a device opens a preview, and the key it shows on first visit.
export interface OpenedPreview {
  port: number;
  key: string;
}

interface Proxy {
  server: Server<Pipe>;
  key: string;
  timer: ReturnType<typeof setTimeout>;
}

function sameKey(given: string, key: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(key);
  return left.length === right.length && timingSafeEqual(left, right);
}

// The request's cookies without the preview's own, which the site never sees.
interface Cookies {
  ours: string | undefined;
  rest: string;
}

function cookiesFor(header: string | null, name: string): Cookies {
  let ours: string | undefined;
  const rest: Array<string> = [];
  for (const part of (header ?? '').split(';')) {
    const [cookie = '', ...value] = part.trim().split('=');
    if (cookie === name) {
      ours = value.join('=');
    } else if (part.trim() !== '') {
      rest.push(part.trim());
    }
  }
  return { ours, rest: rest.join('; ') };
}

// Shows sites running on this computer to paired devices. Each previewed port
// gets a proxy of its own on the address the daemon serves devices on, so a
// site's own links and scripts work as they would at its address here. A
// proxy answers only a browser that came with its key: the first address
// carries the key, which becomes a cookie.
export class PreviewProxies {
  private readonly hostname: string;
  private readonly proxies = new Map<number, Proxy>();

  constructor(hostname: string) {
    this.hostname = hostname;
  }

  // The port and key of the proxy for a port on this computer, started if needed.
  open(target: number): OpenedPreview {
    const running = this.proxies.get(target);
    if (running !== undefined) {
      this.touch(target, running);
      return { port: running.server.port ?? 0, key: running.key };
    }
    const key = randomBytes(24).toString('base64url');
    const cookie = `endjoy_preview_${String(target)}`;
    const origin = `http://localhost:${String(target)}`;
    const server = Bun.serve({
      hostname: this.hostname,
      port: 0,
      fetch: async (request, bunServer) => {
        const proxy = this.proxies.get(target);
        if (proxy !== undefined) {
          this.touch(target, proxy);
        }
        const url = new URL(request.url);
        const given = url.searchParams.get(KEY_PARAM);
        if (given !== null) {
          if (!sameKey(given, key)) {
            return new Response('This preview link is no longer valid. Open the preview from endjoy again.', {
              status: 403,
            });
          }
          url.searchParams.delete(KEY_PARAM);
          return new Response(null, {
            status: 302,
            headers: {
              location: url.pathname + url.search,
              'set-cookie': `${cookie}=${key}; HttpOnly; SameSite=Lax; Path=/`,
            },
          });
        }
        const cookies = cookiesFor(request.headers.get('cookie'), cookie);
        if (cookies.ours === undefined || !sameKey(cookies.ours, key)) {
          return new Response('Open this preview from endjoy.', { status: 401 });
        }
        const path = url.pathname + url.search;
        if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          const protocol = request.headers.get('sec-websocket-protocol')?.split(',')[0]?.trim();
          const upgraded = bunServer.upgrade(request, {
            data: { path, protocol, upstream: undefined, waiting: [] },
            headers: protocol === undefined ? undefined : { 'Sec-WebSocket-Protocol': protocol },
          });
          return upgraded ? undefined : new Response('Upgrade failed', { status: 400 });
        }
        const headers = new Headers(request.headers);
        headers.set('host', `localhost:${String(target)}`);
        // Uncompressed, so the body passes through as the headers describe it.
        headers.set('accept-encoding', 'identity');
        headers.delete('cookie');
        if (cookies.rest !== '') {
          headers.set('cookie', cookies.rest);
        }
        const answer = await fetch(origin + path, {
          method: request.method,
          headers,
          body: request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer(),
          redirect: 'manual',
        }).catch(() => undefined);
        if (answer === undefined) {
          return new Response(`Nothing answers at localhost:${String(target)} on the computer endjoy runs on.`, {
            status: 502,
          });
        }
        const out = new Headers(answer.headers);
        // A redirect to the site's own address stays inside the preview.
        const location = out.get('location');
        if (location?.startsWith(origin) === true) {
          out.set('location', location.slice(origin.length) || '/');
        }
        return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
      },
      websocket: {
        data: { path: '/', protocol: undefined, upstream: undefined, waiting: [] } satisfies Pipe,
        open(socket: ServerWebSocket<Pipe>) {
          const pipe = socket.data;
          const upstream = new WebSocket(
            `ws://localhost:${String(target)}${pipe.path}`,
            pipe.protocol === undefined ? undefined : [pipe.protocol],
          );
          upstream.binaryType = 'arraybuffer';
          pipe.upstream = upstream;
          upstream.addEventListener('open', () => {
            for (const message of pipe.waiting.splice(0)) {
              upstream.send(message);
            }
          });
          upstream.addEventListener('message', (event: MessageEvent<string | ArrayBuffer>) => {
            socket.send(event.data);
          });
          upstream.addEventListener('close', () => {
            socket.close();
          });
          upstream.addEventListener('error', () => {
            socket.close();
          });
        },
        message(socket: ServerWebSocket<Pipe>, message) {
          const { upstream, waiting } = socket.data;
          const data = typeof message === 'string' ? message : new Uint8Array(message).buffer;
          if (upstream?.readyState === WebSocket.OPEN) {
            upstream.send(data);
          } else {
            waiting.push(data);
          }
        },
        close(socket: ServerWebSocket<Pipe>) {
          socket.data.upstream?.close();
        },
      },
    });
    const proxy: Proxy = { server, key, timer: setTimeout(() => undefined, 0) };
    this.proxies.set(target, proxy);
    this.touch(target, proxy);
    return { port: server.port ?? 0, key };
  }

  private touch(target: number, proxy: Proxy): void {
    clearTimeout(proxy.timer);
    proxy.timer = setTimeout(() => {
      void proxy.server.stop(true);
      this.proxies.delete(target);
    }, IDLE_MS);
  }
}
