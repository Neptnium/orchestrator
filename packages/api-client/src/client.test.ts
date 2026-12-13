import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { ApiClient, ApiClientError, ApiHttpError } from './index.js';

const token = 'scripted-test-credential';
const id = '1fa6eae9-9db6-49bb-b59e-3c11bbd9fbdd';
const ts = '2026-12-13T10:00:00.000Z';
const first = {
  seq: 4,
  type: 'session.ready',
  payload: { workdir: '/tmp/été', driver: 'fake', runnerVersion: '1' },
  ts,
};
const second = { ...first, seq: 5 };
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing test port');
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  return new ApiClient({ url: `http://127.0.0.1:${address.port}/prefix`, token });
}

it('resumes complete UTF-8 frames with Last-Event-ID and ignores duplicates', async () => {
  const requests: { url?: string; cursor?: string; authorization?: string }[] = [];
  const client = await serve((req, res) => {
    requests.push({
      url: req.url,
      cursor: req.headers['last-event-id']?.toString(),
      authorization: req.headers.authorization,
    });
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    if (requests.length === 1) {
      res.write('retry: 100\r');
      const frame = Buffer.from(
        `\n\r\n: heartbeat\r\nevent: session-event\r\nid: 4\r\ndata: {\r\ndata: ${JSON.stringify(first).slice(1)}\r\n\r\n`,
      );
      const split = frame.indexOf(Buffer.from('é')) + 1;
      res.write(frame.subarray(0, split));
      res.write(frame.subarray(split));
      res.end('id: 5\nevent: session-event\ndata: incomplete');
    } else {
      res.write(`id: 4\revent: session-event\rdata: ${JSON.stringify(first)}\r\r`);
      res.write('event: pull-request\ndata: null\n\n');
      res.write(`id: 5\nevent: session-event\ndata: ${JSON.stringify(second)}\n\n`);
    }
  });
  const received = [];
  for await (const frame of client.streamSession(id, {
    after: 3,
    signal: AbortSignal.timeout(3000),
  })) {
    received.push(frame);
    if (received.length === 3) break;
  }
  expect(received).toEqual([
    { type: 'session-event', data: first },
    { type: 'pull-request', data: null },
    { type: 'session-event', data: second },
  ]);
  expect(requests).toEqual(
    ['3', '4'].map((cursor) => ({
      url: `/prefix/api/sessions/${id}/stream`,
      cursor,
      authorization: `Bearer ${token}`,
    })),
  );
});

it('stops reconnecting when the token expires', async () => {
  let count = 0;
  const client = await serve((_req, res) => {
    count += 1;
    if (count === 1) {
      res.setHeader('content-type', 'text/event-stream');
      res.end('retry: 100\n\n');
    } else {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ statusCode: 401, error: 'Unauthorized', message: `Expired ${token}` }),
      );
    }
  });
  const read = client.streamSession(id, { signal: AbortSignal.timeout(3000) }).next();
  await expect(read).rejects.toMatchObject({
    name: 'ApiHttpError',
    status: 401,
    body: { message: 'Expired [redacted]' },
  });
  expect(count).toBe(2);
});

it('returns a typed response error for an inconsistent event ID', async () => {
  const client = await serve((_req, res) => {
    res.setHeader('content-type', 'text/event-stream');
    res.end(`id: 3\nevent: session-event\ndata: ${JSON.stringify(first)}\n\n`);
  });
  await expect(client.streamSession(id).next()).rejects.toMatchObject({
    name: 'ApiClientError',
    kind: 'response',
  });
});

it('keeps bearer credentials on the configured origin and rejects redirects', async () => {
  let count = 0;
  const client = await serve((req, res) => {
    count += 1;
    if (req.url === '/prefix/api/auth/me') {
      res.writeHead(307, { location: '/elsewhere' });
    }
    res.end();
  });
  await expect(client.whoami()).rejects.toBeInstanceOf(ApiHttpError);
  expect(count).toBe(1);
});

it('reports malformed successful HTTP responses as typed errors', async () => {
  const client = await serve((_req, res) => res.end('{}'));
  const response = client.whoami();
  await expect(response).rejects.toBeInstanceOf(ApiClientError);
  await expect(response).rejects.toMatchObject({ kind: 'response' });
});

it('cancels a scheduled reconnect when the caller aborts', async () => {
  const cancellation = new AbortController();
  const client = await serve((_req, res) => {
    res.setHeader('content-type', 'text/event-stream');
    res.end('retry: 30000\n\n');
  });
  const stream = client.streamSession(id, { signal: cancellation.signal });
  const read = stream.next();
  const timer = setTimeout(() => {
    cancellation.abort();
  }, 50);
  try {
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    clearTimeout(timer);
  }
});
