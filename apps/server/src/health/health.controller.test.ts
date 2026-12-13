import { createServer, type Socket } from 'node:net';
import { PRODUCT_VERSION } from '@app/protocol';
import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/config.js';
import { HealthController, READINESS_TIMEOUT_MS } from './health.controller.js';

/** The only setting the controller reads. */
function config(databaseUrl: string): AppConfig {
  return { databaseUrl } as AppConfig;
}

describe('HealthController', () => {
  it('is live but not ready when Postgres refuses connections', async () => {
    // Nothing listens on port 1.
    const health = new HealthController(config('postgres://orch:unused@127.0.0.1:1/none'));
    expect(health.live()).toEqual({ status: 'ok', version: PRODUCT_VERSION });
    await expect(health.ready()).rejects.toThrow(ServiceUnavailableException);
    await expect(health.ready()).rejects.toThrow('Database unavailable');
    await expect(health.check()).rejects.toThrow('Database unavailable');
    expect(health.live()).toEqual({ status: 'ok', version: PRODUCT_VERSION });
  });

  it('is not ready when Postgres accepts the connection and never answers', async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => {
      silent.listen(0, '127.0.0.1', resolve);
    });
    const { port } = silent.address() as { port: number };
    const health = new HealthController(
      config(`postgres://orch:unused@127.0.0.1:${port.toString()}/none`),
    );
    try {
      const startedAt = Date.now();
      await expect(health.ready()).rejects.toThrow('Database unavailable');
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS + 2_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
    }
  });

  it('shares one connection attempt between probes, and makes a new one once it timed out', async () => {
    const sockets = new Set<Socket>();
    let open = 0;
    const silent = createServer((socket) => {
      sockets.add(socket);
      open += 1;
      socket.on('close', () => {
        open -= 1;
      });
      socket.on('error', () => undefined);
      // Reads (and ignores) what the client sends, so its close is seen.
      socket.resume();
    });
    await new Promise<void>((resolve) => {
      silent.listen(0, '127.0.0.1', resolve);
    });
    const { port } = silent.address() as { port: number };
    const health = new HealthController(
      config(`postgres://orch:unused@127.0.0.1:${port.toString()}/none`),
    );
    try {
      const probes = Array.from({ length: 5 }, () => health.ready());
      for (const probe of probes) await expect(probe).rejects.toThrow('Database unavailable');
      expect(sockets.size).toBe(1);
      // The stalled attempt is dropped at its connection timeout; later
      // probes try again, one attempt at a time.
      await expect(health.ready()).rejects.toThrow('Database unavailable');
      await expect(health.check()).rejects.toThrow('Database unavailable');
      expect(sockets.size).toBeGreaterThan(1);
      // Each timed-out attempt closed its connection: none piles up.
      await vi.waitFor(
        () => {
          expect(open).toBe(0);
        },
        { timeout: 5_000 },
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
    }
  }, 15_000);
});
