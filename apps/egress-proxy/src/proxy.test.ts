import { once } from 'node:events';
import { createServer as createHttpServer, type IncomingHttpHeaders, request } from 'node:http';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import type { EgressDecision, EgressDecisionRequest } from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { jsonLogger } from './log.js';
import {
  createEgressProxy,
  type EgressProxy,
  forwardedHeaders,
  parseConnectTarget,
} from './proxy.js';

/** Hosts the fake resolver knows: every allowed test name is on loopback. */
const NAMES: Record<string, string[]> = {
  'allowed.test': ['127.0.0.1'],
  'denied.test': ['127.0.0.1'],
  'private.test': ['10.1.2.3'],
  'closed.test': ['127.0.0.1'],
  'slow.test': ['127.0.0.1'],
};

const ALLOWED = new Set(['allowed.test', 'closed.test', '127.0.0.1', 'private.test', 'slow.test']);

let proxy: EgressProxy;
let proxyPort: number;
let echo: Server;
let echoPort: number;
let web: ReturnType<typeof createHttpServer>;
let webPort: number;
let closedPort: number;
let asked: EgressDecisionRequest[] = [];
let resolved: string[] = [];
let failDecisions = false;
/** Releases the decisions about `slow.test` the proxy is waiting for. */
let releaseSlow: () => void = () => undefined;
/** Connections the web server accepted, open or closed. */
let webConnections = 0;
const lines: string[] = [];
const received: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];

function decide(question: EgressDecisionRequest): Promise<EgressDecision> {
  asked.push(question);
  if (failDecisions) return Promise.reject(new Error('server down'));
  if (question.host === 'slow.test') {
    return new Promise((resolve) => {
      releaseSlow = () => {
        resolve({ allow: true, reason: 'allowed', ttlSeconds: 0, sandbox: 'sbx-1:1' });
      };
    });
  }
  return Promise.resolve(
    ALLOWED.has(question.host)
      ? { allow: true, reason: 'allowed', ttlSeconds: 0, sandbox: 'sbx-1:1' }
      : { allow: false, reason: 'not_allowed', ttlSeconds: 0, sandbox: 'sbx-1:1' },
  );
}

beforeAll(async () => {
  echo = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.pipe(socket);
  });
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  echoPort = (echo.address() as AddressInfo).port;

  web = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(201, { 'x-upstream': 'yes', connection: 'keep-alive, x-hop', 'x-hop': '1' });
      res.end(`hello ${req.method ?? ''}`);
    });
  });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  webPort = (web.address() as AddressInfo).port;
  web.on('connection', () => {
    webConnections++;
  });

  // A port nothing listens on: bind, read the port, close.
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });

  proxy = createEgressProxy({
    decide,
    canConnect: (address) => address === '127.0.0.1',
    resolve: (host) => {
      resolved.push(host);
      const addresses = NAMES[host];
      return addresses === undefined
        ? Promise.reject(new Error('ENOTFOUND'))
        : Promise.resolve(addresses);
    },
    log: jsonLogger('info', (line) => lines.push(line)),
    connectTimeoutMs: 2_000,
  });
  proxy.server.listen(0, '127.0.0.1');
  await once(proxy.server, 'listening');
  proxyPort = (proxy.server.address() as AddressInfo).port;
});

afterEach(() => {
  asked = [];
  resolved = [];
  failDecisions = false;
  received.length = 0;
  lines.length = 0;
});

afterAll(async () => {
  await proxy.close();
  await new Promise<void>((resolve) => {
    echo.close(() => {
      resolve();
    });
  });
  web.closeAllConnections();
  await new Promise<void>((resolve) => {
    web.close(() => {
      resolve();
    });
  });
});

/**
 * Waits until a condition holds, checking every 10 ms for 2 s.
 *
 * @param check - The condition.
 */
async function waitUntil(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 200) throw new Error('condition never held');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Answer of the proxy to a raw request: status, headers, body so far, and the socket. */
interface RawAnswer {
  status: number;
  headers: Record<string, string>;
  rest: Buffer;
  socket: Socket;
}

/**
 * Sends a raw request to the proxy and reads its answer's head.
 *
 * @param head - Request line and headers, without the final blank line.
 * @returns The answer.
 */
async function raw(head: string): Promise<RawAnswer> {
  const socket = connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(`${head}\r\n\r\n`);
  let buffer = Buffer.alloc(0);
  for (;;) {
    const [chunk] = (await once(socket, 'data')) as [Buffer];
    buffer = Buffer.concat([buffer, chunk]);
    const end = buffer.indexOf('\r\n\r\n');
    if (end < 0) continue;
    const [statusLine = '', ...headerLines] = buffer.subarray(0, end).toString().split('\r\n');
    const headers: Record<string, string> = {};
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
    return {
      status: Number(statusLine.split(' ')[1]),
      headers,
      rest: buffer.subarray(end + 4),
      socket,
    };
  }
}

/**
 * Reads what remains of an answer until the proxy closes the connection.
 *
 * @param answer - An answer from {@link raw}.
 * @returns The body.
 */
async function body(answer: RawAnswer): Promise<string> {
  const chunks = [answer.rest];
  answer.socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  await once(answer.socket, 'close');
  return Buffer.concat(chunks).toString();
}

describe('CONNECT', () => {
  it('opens a tunnel to an allowed host and relays both ways', async () => {
    const answer = await raw(`CONNECT allowed.test:${String(echoPort)} HTTP/1.1\r\nHost: x`);
    expect(answer.status).toBe(200);
    expect(asked).toEqual([{ address: '127.0.0.1', host: 'allowed.test', port: echoPort }]);
    answer.socket.write('ping through the tunnel');
    const [chunk] = (await once(answer.socket, 'data')) as [Buffer];
    expect(chunk.toString()).toBe('ping through the tunnel');
    answer.socket.destroy();
  });

  it('refuses a host the server does not allow, without resolving it', async () => {
    const answer = await raw(`CONNECT denied.test:443 HTTP/1.1`);
    expect(answer.status).toBe(403);
    expect(answer.headers['proxy-status']).toBe('egress-proxy; error=http_request_denied');
    expect(await body(answer)).toContain(
      "denied.test:443 is not on this sandbox's egress allowlist",
    );
    expect(resolved).toEqual([]);
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      expect.objectContaining({
        level: 'info',
        msg: 'egress denied',
        client: '127.0.0.1',
        host: 'denied.test',
        port: 443,
        reason: 'not_allowed',
      }),
    ]);
    // Logged once a minute per client, host and port.
    await body(await raw(`CONNECT denied.test:443 HTTP/1.1`));
    expect(lines).toHaveLength(1);
  });

  it('normalizes the host before asking, and connects to an IP literal without DNS', async () => {
    const answer = await raw(`CONNECT ALLOWED.test.:${String(echoPort)} HTTP/1.1`);
    expect(answer.status).toBe(200);
    answer.socket.destroy();
    const literal = await raw(`CONNECT 127.0.0.1:${String(echoPort)} HTTP/1.1`);
    expect(literal.status).toBe(200);
    literal.socket.destroy();
    expect(asked.map((question) => question.host)).toEqual(['allowed.test', '127.0.0.1']);
    expect(resolved).toEqual(['allowed.test']);
  });

  it('refuses an allowed name that resolves to a non-public address', async () => {
    const answer = await raw(`CONNECT private.test:443 HTTP/1.1`);
    expect(answer.status).toBe(403);
    expect(answer.headers['proxy-status']).toBe('egress-proxy; error=destination_ip_prohibited');
    expect(await body(answer)).toContain('non-public address');
  });

  it('fails closed when the server cannot answer', async () => {
    failDecisions = true;
    const answer = await raw(`CONNECT allowed.test:443 HTTP/1.1`);
    expect(answer.status).toBe(503);
    expect(answer.headers['proxy-status']).toBe('egress-proxy; error=proxy_internal_error');
  });

  it('answers 502 when the name does not resolve or nothing listens', async () => {
    ALLOWED.add('unknown.test');
    const unresolved = await raw(`CONNECT unknown.test:443 HTTP/1.1`);
    expect(unresolved.status).toBe(502);
    expect(unresolved.headers['proxy-status']).toBe('egress-proxy; error=dns_error');
    ALLOWED.delete('unknown.test');
    const closed = await raw(`CONNECT closed.test:${String(closedPort)} HTTP/1.1`);
    expect(closed.status).toBe(502);
    expect(closed.headers['proxy-status']).toBe('egress-proxy; error=connection_refused');
  });

  it('refuses a target that is not host:port', async () => {
    for (const target of ['allowed.test', 'allowed.test:0', 'allowed.test:99999', 'a b:443']) {
      const answer = await raw(`CONNECT ${target} HTTP/1.1`);
      expect(answer.status, target).toBe(400);
      answer.socket.destroy();
    }
    expect(asked).toEqual([]);
  });
});

describe('plain HTTP', () => {
  /**
   * Sends an absolute-form request through the proxy.
   *
   * @param url - Absolute URL.
   * @param options - Method, headers and body.
   * @returns Status, headers and body of the answer.
   */
  async function viaProxy(
    url: string,
    options: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
    const outgoing = request({
      host: '127.0.0.1',
      port: proxyPort,
      method: options.method ?? 'GET',
      path: url,
      headers: options.headers,
    });
    outgoing.end(options.body);
    const [answer] = (await once(outgoing, 'response')) as [import('node:http').IncomingMessage];
    const chunks: Buffer[] = [];
    for await (const chunk of answer) chunks.push(chunk as Buffer);
    return {
      status: answer.statusCode ?? 0,
      headers: answer.headers,
      body: Buffer.concat(chunks).toString(),
    };
  }

  it('forwards a request to an allowed host with the URL as Host, without hop-by-hop headers', async () => {
    const answer = await viaProxy(`http://allowed.test:${String(webPort)}/path?q=1`, {
      method: 'POST',
      headers: {
        host: 'elsewhere.example',
        'proxy-authorization': 'Basic c2VjcmV0',
        connection: 'keep-alive, x-private',
        'x-private': 'drop me',
        'x-kept': 'kept',
      },
      body: 'payload',
    });
    expect(answer).toMatchObject({ status: 201, body: 'hello POST' });
    expect(answer.headers['x-upstream']).toBe('yes');
    expect(answer.headers['x-hop']).toBeUndefined();
    const [seen] = received;
    expect(seen?.url).toBe('/path?q=1');
    expect(seen?.body).toBe('payload');
    expect(seen?.headers.host).toBe(`allowed.test:${String(webPort)}`);
    expect(seen?.headers['x-kept']).toBe('kept');
    expect(seen?.headers['proxy-authorization']).toBeUndefined();
    expect(seen?.headers['x-private']).toBeUndefined();
    expect(asked).toEqual([{ address: '127.0.0.1', host: 'allowed.test', port: webPort }]);
  });

  it('refuses a host the server does not allow, and never reaches it', async () => {
    const answer = await viaProxy(`http://denied.test:${String(webPort)}/`);
    expect(answer.status).toBe(403);
    expect(answer.headers['proxy-status']).toBe('egress-proxy; error=http_request_denied');
    expect(answer.body).toContain('denied.test:');
    expect(received).toEqual([]);
  });

  it('answers its health check, and refuses other origin-form and https requests', async () => {
    expect(await viaProxy('/healthz')).toMatchObject({ status: 200, body: 'ok\n' });
    expect((await viaProxy('/anything')).status).toBe(400);
    expect((await viaProxy('https://allowed.test/')).status).toBe(400);
    expect((await viaProxy('http://user:pw@allowed.test/')).status).toBe(400);
    expect(asked).toEqual([]);
  });

  it('opens no connection for a client that left while the decision was pending', async () => {
    const before = webConnections;
    const socket = connect(proxyPort, '127.0.0.1');
    socket.on('error', () => undefined);
    await once(socket, 'connect');
    socket.write(
      `POST http://slow.test:${String(webPort)}/upload HTTP/1.1\r\nHost: slow.test\r\nContent-Length: 1000000\r\n\r\npartial`,
    );
    await waitUntil(() => asked.some((question) => question.host === 'slow.test'));
    socket.destroy();
    // Let the proxy see the disconnect before it may dial.
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseSlow();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(webConnections).toBe(before);
  });

  it('refuses upgrades', async () => {
    const answer = await raw(
      `GET http://allowed.test:${String(webPort)}/ HTTP/1.1\r\nHost: allowed.test\r\nConnection: Upgrade\r\nUpgrade: websocket`,
    );
    expect(answer.status).toBe(501);
    answer.socket.destroy();
  });
});

describe('open tunnels', () => {
  it('are closed when a re-check refuses them or names another sandbox, and kept when it fails', async () => {
    let answer: EgressDecision | Error = {
      allow: true,
      reason: 'allowed',
      ttlSeconds: 0,
      sandbox: 'sbx-a:1',
    };
    let checks = 0;
    const rechecking = createEgressProxy({
      decide: () => {
        checks++;
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
      canConnect: () => true,
      resolve: () => Promise.resolve(['127.0.0.1']),
      log: jsonLogger('error', () => undefined),
      recheckMs: 50,
    });
    rechecking.server.listen(0, '127.0.0.1');
    await once(rechecking.server, 'listening');
    const port = (rechecking.server.address() as AddressInfo).port;
    const tunnel = async (): Promise<Socket> => {
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => undefined);
      await once(socket, 'connect');
      socket.write(`CONNECT allowed.test:${String(echoPort)} HTTP/1.1\r\n\r\n`);
      const [head] = (await once(socket, 'data')) as [Buffer];
      expect(head.toString()).toContain(' 200 ');
      return socket;
    };
    try {
      // The server cannot answer: the tunnel stays, still relaying.
      const kept = await tunnel();
      answer = new Error('server restarting');
      await waitUntil(() => checks >= 3);
      kept.write('still there');
      const [echoed] = (await once(kept, 'data')) as [Buffer];
      expect(echoed.toString()).toBe('still there');
      // The address now belongs to another sandbox: closed.
      answer = { allow: true, reason: 'allowed', ttlSeconds: 0, sandbox: 'sbx-b:1' };
      await once(kept, 'close');
      // Refused by a later answer (an allowlist change): closed.
      answer = { allow: true, reason: 'allowed', ttlSeconds: 0, sandbox: 'sbx-a:1' };
      const refused = await tunnel();
      answer = { allow: false, reason: 'not_allowed', ttlSeconds: 0, sandbox: 'sbx-a:1' };
      await once(refused, 'close');
    } finally {
      await rechecking.close();
    }
  });
});

describe('a tunnel the server cannot re-check', () => {
  it('stays open within the grace period, then closes', async () => {
    let failing = false;
    let checks = 0;
    const graceful = createEgressProxy({
      decide: () => {
        checks++;
        return failing
          ? Promise.reject(new Error('decision route unreachable'))
          : Promise.resolve({ allow: true, reason: 'allowed', ttlSeconds: 0, sandbox: 'sbx-a:1' });
      },
      canConnect: () => true,
      resolve: () => Promise.resolve(['127.0.0.1']),
      log: jsonLogger('error', () => undefined),
      recheckMs: 40,
      recheckGraceMs: 300,
    });
    graceful.server.listen(0, '127.0.0.1');
    await once(graceful.server, 'listening');
    const port = (graceful.server.address() as AddressInfo).port;
    try {
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => undefined);
      await once(socket, 'connect');
      socket.write(`CONNECT allowed.test:${String(echoPort)} HTTP/1.1\r\n\r\n`);
      await once(socket, 'data');
      const closed = once(socket, 'close').then(() => Date.now());
      failing = true;
      const failedFrom = Date.now();
      // The first failed re-checks keep it: a server restart is short.
      await waitUntil(() => checks >= 3);
      expect(socket.destroyed).toBe(false);
      // Then, past the grace since the last successful check: closed.
      const at = await Promise.race([
        closed,
        new Promise<number>((resolve) => {
          setTimeout(() => {
            resolve(-1);
          }, 2_000);
        }),
      ]);
      expect(at).toBeGreaterThan(0);
      expect(at - failedFrom).toBeGreaterThanOrEqual(200);
    } finally {
      await graceful.close();
    }
  });
});

describe('parseConnectTarget and forwardedHeaders', () => {
  it('parses host:port and [v6]:port', () => {
    expect(parseConnectTarget('Example.COM:443')).toEqual({ host: 'example.com', port: 443 });
    expect(parseConnectTarget('[2001:db8::1]:8443')).toEqual({ host: '2001:db8::1', port: 8443 });
    expect(parseConnectTarget('2001:db8::1:443')).toBeNull();
    expect(parseConnectTarget('example.com')).toBeNull();
  });

  it('drops hop-by-hop headers and those Connection names', () => {
    expect(
      forwardedHeaders({
        connection: 'close, X-Secret',
        'x-secret': 's',
        te: 'trailers',
        'transfer-encoding': 'chunked',
        'proxy-connection': 'keep-alive',
        accept: '*/*',
      }),
    ).toEqual({ accept: '*/*' });
  });
});
