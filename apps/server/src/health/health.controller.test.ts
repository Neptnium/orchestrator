import { createServer, type Socket } from 'node:net';
import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createDatabase } from '../db/database.js';
import { HealthController, READINESS_TIMEOUT_MS } from './health.controller.js';

describe('HealthController', () => {
  it('is live but not ready when Postgres refuses connections', async () => {
    // Nothing listens on port 1.
    const db = createDatabase('postgres://orch:unused@127.0.0.1:1/none', 1);
    const health = new HealthController(db);
    try {
      expect(health.live()).toEqual({ status: 'ok' });
      await expect(health.ready()).rejects.toThrow(ServiceUnavailableException);
      await expect(health.ready()).rejects.toThrow('Database unavailable');
      await expect(health.check()).rejects.toThrow('Database unavailable');
      expect(health.live()).toEqual({ status: 'ok' });
    } finally {
      await db.destroy();
    }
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
    const db = createDatabase(`postgres://orch:unused@127.0.0.1:${port.toString()}/none`, 1);
    const health = new HealthController(db);
    try {
      const startedAt = Date.now();
      await expect(health.ready()).rejects.toThrow('Database unavailable');
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(READINESS_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(READINESS_TIMEOUT_MS + 2_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
      await db.destroy();
    }
  });

  it('shares one database check between probes, however many arrive while it waits', async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => {
      silent.listen(0, '127.0.0.1', resolve);
    });
    const { port } = silent.address() as { port: number };
    // A pool as large as the server's: every probe could take a connection.
    const db = createDatabase(`postgres://orch:unused@127.0.0.1:${port.toString()}/none`, 10);
    const health = new HealthController(db);
    try {
      const probes = Array.from({ length: 5 }, () => health.ready());
      for (const probe of probes) await expect(probe).rejects.toThrow('Database unavailable');
      // Probes after the deadline, while the first check still waits.
      await expect(health.ready()).rejects.toThrow('Database unavailable');
      await expect(health.check()).rejects.toThrow('Database unavailable');
      expect(sockets.size).toBe(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
      await db.destroy();
    }
  }, 15_000);
});
