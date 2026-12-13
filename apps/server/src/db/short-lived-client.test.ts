import { createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { withShortLivedClient } from './short-lived-client.js';

describe('withShortLivedClient', () => {
  it('sends no statement_timeout in the startup packet, which PgBouncer refuses by default', async () => {
    const received: Buffer[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => received.push(chunk));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as { port: number };
    try {
      await expect(
        withShortLivedClient(`postgres://orch:unused@127.0.0.1:${port.toString()}/none`, 300, () =>
          Promise.resolve('never reached'),
        ),
      ).rejects.toThrow();
      const startup = Buffer.concat(received).toString('latin1');
      expect(startup).toContain('user\0orch');
      expect(startup).not.toContain('statement_timeout');
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
