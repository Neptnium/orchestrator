// SEC-09: what one sandbox (anything holding its runner token) can make the
// server store or send.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { SessionDetail, SessionEvent, UsageReport } from '@app/protocol';
import { Migrator } from 'kysely/migration';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDatabase, DATABASE, type Db, MIGRATIONS } from '../src/db/database.js';
import { EventLogService } from '../src/events/event-log.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const MINUTE = 60_000;
const FAR_FUTURE = '2099-01-01T00:00:00.000Z';

type UsageEvent = Extract<SessionEvent, { type: 'usage.updated' }>;

type Driver = UsageEvent['payload']['driver'];

/** The body of a `usage.updated` event with no meters. */
function usage(
  accountLabel: string,
  planLabel: string,
  driver: Driver = 'fake',
): Omit<UsageEvent, 'seq' | 'ts'> {
  return {
    type: 'usage.updated',
    payload: { driver, accountLabel, planLabel, meters: [] },
  };
}

/** A numbered and stamped {@link usage} event. */
function reading(
  seq: number,
  ts: string,
  accountLabel: string,
  planLabel: string,
  driver: Driver = 'fake',
): UsageEvent {
  return { ...usage(accountLabel, planLabel, driver), seq, ts };
}

describe('SEC-09: what a sandbox can make the server keep', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let config: ReturnType<typeof testConfig>;
  let server: RunningServer;
  let api: ApiClient;
  let db: Db;
  const provider = new StubSandboxProvider();
  const runners: FakeRunner[] = [];

  beforeAll(async () => {
    database = await createTestDatabase();
    config = testConfig(database.url);
    server = await startTestServer(config, provider);
    db = server.app.get<Db>(DATABASE);
    api = new ApiClient(server.url);
    expect((await api.login()).status).toBe(200);
  });

  afterAll(async () => {
    for (const runner of runners) await runner.close();
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  });

  async function connect(
    sandboxId: string,
    sessions: { sessionId: string; lastSeq: number }[] = [],
  ): Promise<FakeRunner> {
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    runners.push(runner);
    await runner.connect(sessions);
    return runner;
  }

  /** Creates a session, attaches a runner and stores `session.ready` at seq 2. */
  async function attachedSession(name: string): Promise<{
    session: SessionDetail;
    sandboxId: string;
    runner: FakeRunner;
  }> {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const runner = await connect(sandboxId);
    await runner.nextCommand('session.attach');
    await runner.emit(session.id, 2, [
      {
        type: 'session.ready',
        payload: { driver: session.driver, workdir: '/data/workspace', runnerVersion: 'test' },
      },
    ]);
    return { session, sandboxId, runner };
  }

  /** Account labels of a user's usage rows for a driver, oldest reading first. */
  async function labels(userId: string, driver: Driver): Promise<(string | null)[]> {
    const rows = await db
      .selectFrom('usage_reports')
      .select('account_label')
      .where('user_id', '=', userId)
      .where('driver', '=', driver)
      .orderBy('reported_at')
      .orderBy('seq')
      .execute();
    return rows.map((row) => row.account_label);
  }

  function sessionRow(sessionId: string) {
    return db
      .selectFrom('sessions')
      .select(['last_seq', 'last_activity_at'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
  }

  it('refuses a batch with an event stamped far ahead of the server clock and stores none of it', async () => {
    const { session, sandboxId, runner } = await attachedSession('far future');
    const before = await sessionRow(session.id);
    const log = server.app.get(EventLogService);

    runner.send({
      type: 'events',
      sessionId: session.id,
      events: [
        {
          seq: 3,
          type: 'turn.started',
          payload: { turnId: 't-1' },
          ts: new Date().toISOString(),
        },
        reading(4, FAR_FUTURE, 'real@example.test', 'planted'),
      ],
    });
    const refusal = await waitFor(
      () => runner.received.find((message) => message.type === 'error'),
      'refusal of the future timestamp',
    );
    expect(refusal).toMatchObject({
      code: 'protocol_error',
      message: expect.stringMatching(/ahead of the server clock/) as unknown,
    });
    await waitFor(
      () => (runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
      'closed runner connection',
    );
    expect(runner.acked.get(session.id)).toBe(2);
    expect(await log.getEvent(session.id, 3)).toBeNull();
    expect(await log.getEvent(session.id, 4)).toBeNull();
    expect(await sessionRow(session.id)).toEqual(before);
    expect(await api.json('GET', '/api/usage')).toEqual([]);

    // The runner reconnects and resends; an honest clock is accepted.
    const again = await connect(sandboxId, [{ sessionId: session.id, lastSeq: 4 }]);
    expect(again.welcome?.acked).toContainEqual({ sessionId: session.id, lastSeq: 2 });
    const [, honest] = await again.emit(session.id, 3, [
      { type: 'turn.started', payload: { turnId: 't-1' } },
      usage('real@example.test', 'honest'),
    ]);
    expect(again.acked.get(session.id)).toBe(4);
    const reports = await api.json<UsageReport[]>('GET', '/api/usage');
    expect(reports).toEqual([
      expect.objectContaining({
        accountLabel: 'real@example.test',
        planLabel: 'honest',
        reportedAt: honest?.ts,
      }),
    ]);
    expect((await sessionRow(session.id)).last_activity_at.getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
  });

  it('accepts a timestamp within the allowed skew (5 minutes by default) and refuses one beyond it', async () => {
    const { session, sandboxId } = await attachedSession('skew');
    const log = server.app.get(EventLogService);

    const near = reading(3, new Date(Date.now() + 2 * MINUTE).toISOString(), 'near@x.test', 'n');
    expect(await log.ingestRunnerEvents(sandboxId, session.id, [near])).toMatchObject({
      upToSeq: 3,
      rejected: null,
      closedReason: null,
      conflictSeq: null,
      gap: false,
    });

    const far = reading(4, new Date(Date.now() + 10 * MINUTE).toISOString(), 'far@x.test', 'f');
    expect(await log.ingestRunnerEvents(sandboxId, session.id, [far])).toMatchObject({
      rejected: expect.stringMatching(/ahead of the server clock/) as unknown,
      closedReason: null,
      conflictSeq: null,
      gap: false,
    });
    expect(await log.getEvent(session.id, 4)).toBeNull();
    expect((await sessionRow(session.id)).last_seq).toBe(3);

    // An identical resend of the accepted event is still a harmless duplicate.
    expect(await log.ingestRunnerEvents(sandboxId, session.id, [near])).toMatchObject({
      upToSeq: 3,
      rejected: null,
      conflictSeq: null,
    });
  });

  it('keeps the newest readings of at most 10 accounts per user and driver by default', async () => {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'usage flood',
      driver: 'codex',
    });
    const sandboxId = session.sandboxId ?? '';
    const log = server.app.get(EventLogService);
    const ingest = async (...events: UsageEvent[]) => {
      expect(await log.ingestRunnerEvents(sandboxId, session.id, events)).toMatchObject({
        upToSeq: events.at(-1)?.seq,
        rejected: null,
        closedReason: null,
        conflictSeq: null,
        gap: false,
      });
    };
    const { owner_id: ownerId } = await db
      .selectFrom('sessions')
      .select('owner_id')
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    // Readings of another driver (the tests above) and of another user are
    // outside this cap.
    const fakeLabels = await labels(ownerId, 'fake');
    expect(fakeLabels.length).toBeGreaterThan(0);
    const otherId = randomUUID();
    await db
      .insertInto('users')
      .values({ id: otherId, email: 'other-owner@example.test', password_hash: 'unused' })
      .execute();
    await db
      .insertInto('usage_reports')
      .values({
        user_id: otherId,
        driver: 'codex',
        account_label: 'other@x.test',
        plan_label: null,
        meters: '[]',
        session_id: randomUUID(),
        reported_at: new Date(Date.now() - 120 * MINUTE).toISOString(),
        seq: 1,
      })
      .execute();

    const base = Date.now() - 60 * MINUTE;
    const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
    const invented = (index: number) => `invented-${String(index).padStart(2, '0')}@x.test`;
    const newestInvented = (from: number) =>
      Array.from({ length: 25 - from }, (_, i) => invented(from + i));
    await ingest(reading(2, at(0), 'real@example.test', 'first', 'codex'));
    await ingest(
      ...Array.from({ length: 25 }, (_, i) => reading(3 + i, at(1 + i), invented(i), 'x', 'codex')),
    );
    expect(await labels(ownerId, 'codex')).toEqual(newestInvented(15));

    // The honest reading is the newest again: it is back, the oldest invented one goes.
    await ingest(reading(28, new Date().toISOString(), 'real@example.test', 'honest', 'codex'));
    expect(await labels(ownerId, 'codex')).toEqual([...newestInvented(16), 'real@example.test']);

    // A new account with a reading older than the ten kept ones is not kept.
    await ingest(reading(29, at(-10), 'late@x.test', 'late', 'codex'));
    expect(await labels(ownerId, 'codex')).toEqual([...newestInvented(16), 'real@example.test']);

    expect(await labels(ownerId, 'fake')).toEqual(fakeLabels);
    expect(await labels(otherId, 'codex')).toEqual(['other@x.test']);
  });
});

it('SEC-09: the migration drops usage readings and last activity planted in the future', async () => {
  const name = Object.keys(MIGRATIONS).find((key) => key.endsWith('-sandbox-volume-caps')) ?? '';
  expect(name).not.toBe('');
  const earlier = Object.fromEntries(Object.entries(MIGRATIONS).filter(([key]) => key < name));
  const database = await createTestDatabase();
  const db = createDatabase(database.url, 2);
  try {
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();
    const ownerId = randomUUID();
    await db
      .insertInto('users')
      .values({ id: ownerId, email: 'planted@example.test', password_hash: 'unused' })
      .execute();
    const planted = randomUUID();
    const honest = randomUUID();
    const recent = new Date(Date.now() - MINUTE);
    await db
      .insertInto('sessions')
      .values(
        [
          [planted, FAR_FUTURE],
          [honest, recent.toISOString()],
        ].map(([id = '', last_activity_at = '']) => ({
          id,
          owner_id: ownerId,
          driver: 'fake',
          name: 'planted',
          status: 'stopped',
          sandbox_id: null,
          repo_url: null,
          last_activity_at,
        })),
      )
      .execute();
    await db
      .insertInto('usage_reports')
      .values(
        [
          ['planted@x.test', planted, FAR_FUTURE],
          ['honest@x.test', honest, recent.toISOString()],
        ].map(([account_label = '', session_id = '', reported_at = '']) => ({
          user_id: ownerId,
          driver: 'fake',
          account_label,
          plan_label: null,
          meters: '[]',
          session_id,
          reported_at,
          seq: 2,
        })),
      )
      .execute();

    const migrated = await new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(MIGRATIONS) },
    }).migrateToLatest();
    expect(migrated.error).toBeUndefined();

    expect(
      await db
        .selectFrom('usage_reports')
        .select('account_label')
        .orderBy('account_label')
        .execute(),
    ).toEqual([{ account_label: 'honest@x.test' }]);
    const sessions = await db.selectFrom('sessions').select(['id', 'last_activity_at']).execute();
    const byId = new Map(sessions.map((row) => [row.id, row.last_activity_at.getTime()]));
    expect(byId.get(honest)).toBe(recent.getTime());
    expect(byId.get(planted)).toBeLessThanOrEqual(Date.now());
    expect(byId.get(planted)).toBeGreaterThan(recent.getTime());
  } finally {
    await db.destroy();
    await database.drop();
  }
});
