import { AsyncLocalStorage } from 'node:async_hooks';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SessionDetail } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import { SessionStreamService } from '../src/sessions/session-stream.service.js';
import {
  ApiClient,
  createTestDatabase,
  SseReader,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
} from './harness.js';

const measurement = vi.hoisted(() => ({
  stream: undefined as AsyncLocalStorage<boolean> | undefined,
  queries: 0,
  leaseInserts: 0,
  leaseRenewals: 0,
  leaseDeletes: 0,
}));
vi.mock('../src/db/database.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/database.js')>();
  const createDatabase: typeof actual.createDatabase = (url, max, logger) =>
    actual.createDatabase(url, max, logger, (event) => {
      if (event.level !== 'query') return;
      const leaseWrite = /^(insert into|update|delete from) "?stream_leases"? /i.exec(
        event.query.sql.trim(),
      )?.[1];
      if (leaseWrite === 'insert into') measurement.leaseInserts++;
      if (leaseWrite === 'update') measurement.leaseRenewals++;
      if (leaseWrite === 'delete from') measurement.leaseDeletes++;
      if (measurement.stream?.getStore() || leaseWrite !== undefined) measurement.queries++;
    });
  return { ...actual, createDatabase };
});

it.runIf(process.env.ORCH_MEASURE_STREAM_QUERIES === '1')(
  'measures idle PostgreSQL queries with 50 open streams on one session',
  async () => {
    const database = await createTestDatabase();
    const config = testConfig(database.url);
    const readers = Array.from({ length: 50 }, () => new SseReader());
    const server = await startTestServer(config, new StubSandboxProvider());
    try {
      const api = new ApiClient(server.url);
      expect((await api.login()).status).toBe(200);
      const session = await api.json<SessionDetail>('POST', '/api/sessions', {
        name: 'stream benchmark',
      });
      const service = server.app.get(SessionStreamService);
      const serve = service.serve.bind(service);
      const scope = new AsyncLocalStorage<boolean>();
      measurement.stream = scope;
      vi.spyOn(service, 'serve').mockImplementation((...args) =>
        scope.run(true, () => serve(...args)),
      );
      const url = `${server.url}/api/sessions/${session.id}/stream`;
      await Promise.all(readers.map((reader) => reader.open(url, api.cookieHeader)));
      await waitFor(
        () => readers.every((reader) => reader.events.length > 0) || undefined,
        'initial replay',
      );
      await sleep(2_000);
      const { leaseInserts, leaseRenewals, leaseDeletes, queries } = measurement;
      const start = performance.now();
      await sleep(32_000);
      const seconds = (performance.now() - start) / 1000;
      const idleQueries = measurement.queries - queries;
      const renewals = measurement.leaseRenewals - leaseRenewals;
      const sweeps = measurement.leaseDeletes - leaseDeletes;
      console.info(
        `50 streams: ${idleQueries} queries in ${seconds.toFixed(2)} s (${(idleQueries / seconds).toFixed(2)} queries/s), including ${renewals} renewal and ${sweeps} lease cleanup queries. Opening the streams inserted ${leaseInserts} leases.`,
      );
      if (leaseInserts > 0) {
        expect(leaseInserts).toBe(50);
        expect(renewals).toBe(1);
      }
      expect(readers.every((reader) => !reader.ended)).toBe(true);
    } finally {
      await Promise.all(readers.map((reader) => reader.close()));
      await server.close();
      await rm(config.blob.dir, { recursive: true, force: true });
      await database.drop();
    }
  },
);
