import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type SessionDetail,
  type SessionEvent,
  type UsageReport,
  UsageReportSchema,
} from '@app/protocol';
import { Migrator } from 'kysely/migration';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { JsonLogger } from '../src/common/logger.js';
import { createDatabase, DATABASE, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { EventLogService } from '../src/events/event-log.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  SseReader,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

type UsageEvent = Extract<SessionEvent, { type: 'usage.updated' }>;
const USAGE_PATH = '/api/usage';
const ACCOUNT = 'test-account@example.test';
const EARLIER = '2020-01-01T09:00:00.000100Z';
const LATER = '2020-01-01T09:00:00.000200Z';

function reading(
  seq: number,
  ts: string,
  driver: UsageReport['driver'] = 'codex',
  accountLabel: string | null = ACCOUNT,
): UsageEvent {
  return {
    type: 'usage.updated',
    seq,
    ts,
    payload: {
      driver,
      accountLabel,
      planLabel: null,
      meters: [
        {
          meterId: 'primary',
          label: null,
          model: null,
          windowSeconds: 18000,
          usedPercent: 105,
          resetsAt: '2020-01-01T10:00:00.000Z',
          status: 'exceeded',
        },
      ],
    },
  };
}

function report(sessionId: string, event: UsageEvent): UsageReport {
  return { ...event.payload, sessionId, reportedAt: event.ts };
}

describe('GET /api/usage and the runner projection', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let config: ReturnType<typeof testConfig>;
  let provider: StubSandboxProvider;
  let db: Db;
  let owner: ApiClient;
  let other: ApiClient;

  beforeAll(async () => {
    database = await createTestDatabase();
    config = testConfig(database.url, { CLAUDE_CODE_OAUTH_TOKEN: 'scripted-driver-usage-test' });
    provider = new StubSandboxProvider();
    server = await startTestServer(config, provider);
    db = server.app.get<Db>(DATABASE);
    owner = new ApiClient(server.url);
    expect((await owner.login()).status).toBe(200);
    await db
      .insertInto('users')
      .values({
        id: randomUUID(),
        email: 'second-user@example.test',
        password_hash: await hashPassword('scripted-second-password'),
      })
      .execute();
    other = new ApiClient(server.url);
    expect((await other.login('second-user@example.test', 'scripted-second-password')).status).toBe(
      200,
    );
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  });

  async function createSession(
    api: ApiClient,
    driver: UsageReport['driver'],
  ): Promise<SessionDetail> {
    return api.json<SessionDetail>('POST', '/api/sessions', { name: 'usage test', driver });
  }

  async function attach(api: ApiClient, session: SessionDetail): Promise<FakeRunner> {
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    await runner.connect();
    await runner.nextCommand('session.attach');
    await runner.emit(session.id, 2, [
      {
        type: 'session.ready',
        payload: { driver: session.driver, workdir: '/data/workspace', runnerVersion: 'test' },
      },
    ]);
    return runner;
  }

  async function ingest(session: SessionDetail, ...events: UsageEvent[]): Promise<void> {
    const result = await server.app
      .get(EventLogService)
      .ingestRunnerEvents(session.sandboxId ?? '', session.id, events);
    expect(result).toMatchObject({
      upToSeq: events.at(-1)?.seq,
      conflictSeq: null,
      rejected: null,
      closedReason: null,
      gap: false,
    });
  }

  it('requires authentication and returns an empty list for a new user', async () => {
    const anonymous = new ApiClient(server.url);
    expect((await anonymous.request('GET', USAGE_PATH)).status).toBe(401);
    const response = await owner.request('GET', USAGE_PATH);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual([]);
  });

  it('replaces whole snapshots by event time then seq, keeps accounts private, and survives deletion', async () => {
    const first = await createSession(owner, 'codex');
    const second = await createSession(owner, 'codex');
    const claude = await createSession(owner, 'claude-code');
    const otherSession = await createSession(other, 'codex');
    const runner = await attach(owner, second);
    const stream = new SseReader();
    try {
      const initial = reading(2, EARLIER);
      const claudeReading = reading(2, EARLIER, 'claude-code');
      await ingest(first, initial);
      await ingest(claude, claudeReading);
      expect(await owner.json('GET', USAGE_PATH)).toEqual([
        report(claude.id, claudeReading),
        report(first.id, initial),
      ]);
      expect(await other.json('GET', USAGE_PATH)).toEqual([]);

      await stream.open(`${server.url}/api/sessions/${second.id}/stream`, owner.cookieHeader, 2);
      const newer = reading(3, LATER);
      newer.payload.planLabel = 'reported plan';
      newer.payload.meters = [];
      runner.send({ type: 'events', sessionId: second.id, events: [newer] });
      await waitFor(() => stream.events.find((event) => event.seq === 3), 'live usage event');
      expect(stream.events[0]).toMatchObject({
        type: 'usage.updated',
        seq: 3,
        payload: newer.payload,
      });
      expect(await owner.json('GET', USAGE_PATH)).toEqual([
        report(claude.id, claudeReading),
        report(second.id, newer),
      ]);

      const tie = reading(4, LATER);
      const outOfOrder = reading(5, EARLIER);
      await ingest(second, tie, outOfOrder);
      await ingest(first, initial); // An exact replay from another session.
      const unnamed = reading(6, LATER, 'codex', null);
      const named = reading(7, LATER, 'codex', 'separate-account@example.test');
      const unnamedAgain = reading(8, LATER, 'codex', null);
      unnamedAgain.payload.meters = [];
      const mismatched = reading(9, LATER, 'fake', 'unexpected-driver@example.test');
      await ingest(second, unnamed, named, unnamedAgain, mismatched);
      const otherReading = reading(2, LATER, 'codex', 'other-account@example.test');
      await ingest(otherSession, otherReading);

      const expected = [
        report(claude.id, claudeReading),
        report(second.id, named),
        report(second.id, tie),
        report(second.id, unnamedAgain),
      ];
      const body = await owner.json('GET', USAGE_PATH);
      expect(UsageReportSchema.array().parse(body)).toEqual(expected);
      expect(body).toEqual(expected);
      expect(await other.json('GET', USAGE_PATH)).toEqual([report(otherSession.id, otherReading)]);
      for (const path of ['events', 'stream']) {
        expect((await other.request('GET', `/api/sessions/${second.id}/${path}`)).status).toBe(404);
      }

      await stream.close();
      expect((await owner.request('POST', `/api/sessions/${second.id}/stop`)).status).toBe(202);
      await runner.nextCommand('session.detach');
      await runner.emit(second.id, 10, [
        { type: 'session.detached', payload: { reason: 'stop_requested' } },
      ]);
      await waitFor(async () => {
        const detail = await owner.json<SessionDetail>('GET', `/api/sessions/${second.id}`);
        return detail.status === 'stopped' ? true : undefined;
      }, 'terminal session');
      expect((await owner.request('DELETE', `/api/sessions/${second.id}`)).status).toBe(204);
      expect(await server.app.get(EventLogService).getEvent(second.id, 3)).toBeNull();
      expect(await owner.json('GET', USAGE_PATH)).toEqual(expected);
    } finally {
      await stream.close();
      await runner.close();
    }
  });

  it('rolls back both the event and the projection if the writer is superseded', async () => {
    const session = await createSession(owner, 'codex');
    const event = reading(2, LATER, 'codex', 'rolled-back@example.test');
    const log = server.app.get(EventLogService);
    let fenceChecks = 0;
    const result = await log.ingestRunnerEvents(
      session.sandboxId ?? '',
      session.id,
      [event],
      () => ++fenceChecks === 1,
    );
    expect(result.superseded).toBe(true);
    expect(await log.getEvent(session.id, event.seq)).toBeNull();
    expect(
      await db
        .selectFrom('usage_reports')
        .select('account_label')
        .where('account_label', '=', event.payload.accountLabel)
        .execute(),
    ).toEqual([]);
  });

  it('keeps labels out of errors and logs for malformed chunks and invalid stored reports', async () => {
    const session = await createSession(owner, 'codex');
    const runner = await attach(owner, session);
    const warn = vi.spyOn(JsonLogger.prototype, 'warn');
    const error = vi.spyOn(JsonLogger.prototype, 'error');
    const label = 'private-test-label@example.test';
    try {
      const parts = ['{"type":"usage.updated",', `"payload":{"accountLabel":${label}}}`];
      for (const [index, data] of parts.entries()) {
        runner.send({
          type: 'event.chunk',
          seq: 3,
          sessionId: session.id,
          index,
          count: parts.length,
          data,
        });
      }
      const runnerError = await waitFor(
        () => runner.received.find((frame) => frame.type === 'error'),
        'malformed chunk rejection',
      );
      expect(runnerError).toMatchObject({ code: 'protocol_error', message: 'Invalid event chunk' });
      expect(warn).toHaveBeenCalledWith(
        'closing runner connection',
        expect.objectContaining({ message: 'Invalid event chunk' }),
      );

      const event = reading(3, LATER, 'codex', label);
      await ingest(session, event);
      await db
        .updateTable('usage_reports')
        .set({ meters: '[{}]' })
        .where('account_label', '=', label)
        .execute();
      const response = await owner.request('GET', USAGE_PATH);
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain(label);
      expect(JSON.stringify([...warn.mock.calls, ...error.mock.calls])).not.toContain(label);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      await runner.close();
    }
  });
});

it('backfills historical usage by owner, driver, account, event time and seq', async () => {
  const migrations = await migrationProvider.getMigrations();
  const name = Object.keys(migrations).find((key) => key.endsWith('-usage')) ?? '';
  expect(name).not.toBe('');
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
  const database = await createTestDatabase();
  const db = createDatabase(database.url, 2);
  const config = testConfig(database.url);
  let server: RunningServer | undefined;
  try {
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();
    const ownerId = randomUUID();
    const otherId = randomUUID();
    await db
      .insertInto('users')
      .values([
        { id: ownerId, email: ADMIN_EMAIL, password_hash: await hashPassword(ADMIN_PASSWORD) },
        { id: otherId, email: 'old-user@example.test', password_hash: 'unused' },
      ])
      .execute();
    const first = randomUUID();
    const second = randomUUID();
    const other = randomUUID();
    await db
      .insertInto('sessions')
      .values(
        [
          [first, ownerId],
          [second, ownerId],
          [other, otherId],
        ].map(([id = '', owner_id = '']) => ({
          id,
          owner_id,
          driver: 'codex',
          name: 'historical usage',
          status: 'stopped',
          sandbox_id: null,
          repo_url: null,
          last_seq: 4,
        })),
      )
      .execute();
    const best = reading(2, LATER);
    best.payload.meters = [];
    const unnamed = reading(4, LATER, 'codex', null);
    const events = [
      [first, reading(1, LATER)],
      [second, best],
      [second, reading(3, EARLIER)],
      [second, unnamed],
      [other, reading(1, LATER, 'codex', 'old-other-account@example.test')],
    ] as const;
    await db
      .insertInto('session_events')
      .values(
        events.map(([session_id, event]) => ({
          session_id,
          seq: event.seq,
          created_at: event.ts,
          type: event.type,
          payload: JSON.stringify(event.payload),
        })),
      )
      .execute();

    server = await startTestServer(config, new StubSandboxProvider());
    const owner = new ApiClient(server.url);
    expect((await owner.login()).status).toBe(200);
    expect(await owner.json('GET', USAGE_PATH)).toEqual([
      report(second, best),
      report(second, unnamed),
    ]);
  } finally {
    await server?.close();
    await db.destroy();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
