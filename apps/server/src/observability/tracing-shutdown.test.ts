import { createServer, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTracing } from './tracing-sdk.js';
import { tracer, tracingActive } from './tracing.js';

const sockets = new Set<Socket>();
const silent = createServer((socket) => {
  sockets.add(socket);
  socket.on('error', () => undefined);
});
let silentPort = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    silent.listen(0, '127.0.0.1', resolve);
  });
  silentPort = (silent.address() as { port: number }).port;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => silent.close(resolve));
});

describe('trace flush at shutdown', () => {
  it.each([
    ['refuses connections', 'http://127.0.0.1:1/v1/traces'],
    ['never answers', () => `http://127.0.0.1:${silentPort.toString()}/v1/traces`],
  ] as const)(
    'neither fails nor outlasts its budget when the collector %s',
    async (_case, endpoint) => {
      const tracing = startTracing({
        endpoint: typeof endpoint === 'function' ? endpoint() : endpoint,
        headers: {},
        sampleRatio: 1,
        serviceName: 'test-server',
      });
      tracer.startSpan('queued at shutdown').end();
      const startedAt = Date.now();
      await expect(tracing.shutdown(500)).resolves.toBeUndefined();
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(tracingActive()).toBe(false);
    },
  );
});
