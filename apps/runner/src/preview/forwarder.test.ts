import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type PreviewOpenMessage, type RunnerMessage } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { PreviewForwarder } from './forwarder.js';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  return (server.address() as AddressInfo).port;
}

function harness(allowed: (port: number) => boolean, options: Partial<PreviewOpenMessage>) {
  const request: PreviewOpenMessage = {
    type: 'preview.open',
    sessionId: randomUUID(),
    streamId: randomUUID(),
    port: 5173,
    method: 'GET',
    path: '/test?value=1',
    headers: [],
    body: false,
    upgrade: false,
    ...options,
  };
  const streamId = request.streamId;
  const messages: RunnerMessage[] = [];
  const forwarder = new PreviewForwarder(
    (port) => Promise.resolve(allowed(port)),
    () => true,
    (message) => {
      messages.push(message);
      if (message.type === 'preview.data') {
        queueMicrotask(() => {
          forwarder.receive({ type: 'preview.ack', streamId });
        });
      }
      return true;
    },
  );
  const wait = (type: RunnerMessage['type']) =>
    vi.waitFor(() => {
      const message = messages.find((candidate) => candidate.type === type);
      expect(message).toBeDefined();
      return message;
    });
  const contents = () =>
    Buffer.concat(
      messages.flatMap((message) =>
        message.type === 'preview.data' ? [Buffer.from(message.data, 'base64')] : [],
      ),
    );
  forwarder.receive(request);
  return { forwarder, streamId, wait, contents };
}

describe('loopback preview forwarding', () => {
  it('forwards HTTP status, headers, path and response bytes', async () => {
    const port = await listen(
      createServer((request, response) => {
        expect(request.url).toBe('/test?value=1');
        expect(request.headers.host).toMatch(/^127\.0\.0\.1:/);
        response.writeHead(201, { 'x-preview-fixture': 'local' });
        response.end('hello preview');
      }),
    );
    const tunnel = harness((candidate) => candidate === port, { port });
    await tunnel.wait('preview.ready');
    tunnel.forwarder.receive({ type: 'preview.end', streamId: tunnel.streamId });
    const headers = await tunnel.wait('preview.headers');
    if (headers?.type !== 'preview.headers') throw new Error('Missing response headers');
    expect(headers.status).toBe(201);
    expect(headers.headers).toContainEqual(['x-preview-fixture', 'local']);
    await tunnel.wait('preview.end');
    expect(tunnel.contents().toString()).toBe('hello preview');
  });

  it('streams chunked uploads and returns each chunk before the upload ends', async () => {
    const port = await listen(
      createServer((request, response) => {
        expect(request.headers['transfer-encoding']).toBe('chunked');
        request.pipe(response);
      }),
    );
    const tunnel = harness((candidate) => candidate === port, { port, method: 'POST', body: true });
    await tunnel.wait('preview.ready');
    const data = (body: string) => {
      tunnel.forwarder.receive({
        type: 'preview.data',
        streamId: tunnel.streamId,
        data: Buffer.from(body).toString('base64'),
      });
    };
    data('first');
    await tunnel.wait('preview.ack');
    await tunnel.wait('preview.data');
    expect(tunnel.contents().toString()).toBe('first');
    data(' second');
    await vi.waitFor(() => {
      expect(tunnel.contents().toString()).toBe('first second');
    });
    tunnel.forwarder.receive({ type: 'preview.end', streamId: tunnel.streamId });
    await tunnel.wait('preview.end');
  });

  it('passes a WebSocket handshake and bytes in both directions', async () => {
    const server = createServer();
    const port = await listen(server);
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) =>
      ws.on('message', (message) => {
        ws.send(message, { binary: false });
      }),
    );
    const tunnel = harness((candidate) => candidate === port, {
      port,
      upgrade: true,
      headers: [
        ['Connection', 'Upgrade'],
        ['Upgrade', 'websocket'],
        ['Sec-WebSocket-Version', '13'],
        ['Sec-WebSocket-Key', 'dGhlIHNhbXBsZSBub25jZQ=='],
      ],
    });
    try {
      expect(await tunnel.wait('preview.headers')).toMatchObject({ status: 101 });
      // One masked client text frame containing "ok".
      const frame = Buffer.from([0x81, 0x82, 1, 2, 3, 4, 0x6e, 0x69]);
      tunnel.forwarder.receive({
        type: 'preview.data',
        streamId: tunnel.streamId,
        data: frame.toString('base64'),
      });
      await tunnel.wait('preview.data');
      expect(tunnel.contents()).toEqual(Buffer.from([0x81, 2, 0x6f, 0x6b]));
    } finally {
      tunnel.forwarder.close();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    }
  });

  it('fails cleanly for a listener that closed and refuses unreported ports or non-loopback URLs', async () => {
    const server = createServer();
    const port = await listen(server);
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    servers.pop();
    const gone = harness(() => true, { port });
    expect(await gone.wait('preview.abort')).toMatchObject({ reason: 'unavailable' });

    const unreported = harness(() => false, { port });
    expect(await unreported.wait('preview.abort')).toMatchObject({ reason: 'unavailable' });

    const remote = harness(() => true, { port, path: 'http://example.test/' });
    expect(await remote.wait('preview.abort')).toMatchObject({ reason: 'invalid' });
  });
});
