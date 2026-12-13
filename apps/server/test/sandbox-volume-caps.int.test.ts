// SEC-09: what one sandbox (anything holding its runner token) can make the
// server store or send.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { EventBody, EventsPage, SessionDetail, SessionEvent } from '@app/protocol';
import { Migrator } from 'kysely/migration';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDatabase, DATABASE, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { EventLogService } from '../src/events/event-log.service.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import type { RunningServer } from '../src/server.js';
import { CommandsService } from '../src/sessions/commands.service.js';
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
const CLOCK_AHEAD = /^Event \d+ is stamped more than 300 s ahead of the server clock\.$/;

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

/** A `permission.requested` body of turn `t-1`. */
function permission(requestId: string): EventBody {
  return {
    type: 'permission.requested',
    payload: {
      turnId: 't-1',
      requestId,
      toolCallId: null,
      title: 'Run a command',
      description: null,
      options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
    },
  };
}

const TURN: EventBody = { type: 'turn.started', payload: { turnId: 't-1' } };

/** A `permission.resolved` body of turn `t-1`. */
function resolved(requestId: string, source: 'user' | 'approval_mode' = 'user'): EventBody {
  return {
    type: 'permission.resolved',
    payload: { turnId: 't-1', requestId, decision: 'allow', optionId: 'allow', source },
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

  /** Stops an attached session (its runner detaches at `seq`) and deletes it. */
  async function stopAndDelete(session: SessionDetail, runner: FakeRunner, seq: number) {
    const path = `/api/sessions/${session.id}`;
    expect((await api.request('POST', `${path}/stop`)).status).toBe(202);
    await runner.nextCommand('session.detach');
    await runner.emit(session.id, seq, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', path);
      return detail.status === 'stopped' ? true : undefined;
    }, 'stopped session');
    expect((await api.request('DELETE', path)).status).toBe(204);
  }

  /** The session's `needs_input` notifications, oldest first. */
  function needsInput(sessionId: string) {
    return db
      .selectFrom('notifications')
      .select(['id', 'read_at', 'dedupe_key'])
      .where('session_id', '=', sessionId)
      .where('type', '=', 'needs_input')
      .orderBy('position')
      .execute();
  }

  /** Receipt keys naming a session: permission keys start with its id, the PR keys here contain it. */
  async function receiptKeys(sessionId: string): Promise<string[]> {
    const rows = await db
      .selectFrom('notification_receipts')
      .select('dedupe_key')
      .where('dedupe_key', 'like', `%${sessionId}%`)
      .orderBy('dedupe_key')
      .execute();
    return rows.map((row) => row.dedupe_key);
  }

  function sessionRow(sessionId: string) {
    return db
      .selectFrom('sessions')
      .select(['last_seq', 'last_activity_at'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
  }

  it('fails the session at an event stamped far ahead of the server clock, keeping the events before it', async () => {
    const { session, sandboxId, runner } = await attachedSession('far future');
    const pending = await server.app.get(CommandsService).enqueue(db, sandboxId, {
      kind: 'session.cancel',
      sessionId: session.id,
    });
    const turn: SessionEvent = {
      seq: 3,
      type: 'turn.started',
      payload: { turnId: 't-1' },
      ts: new Date().toISOString(),
    };
    const after: SessionEvent = {
      seq: 5,
      type: 'assistant.delta',
      payload: { turnId: 't-1', messageId: 'm-1', text: 'after the planted reading' },
      ts: turn.ts,
    };
    runner.received.length = 0;
    runner.send({
      type: 'events',
      sessionId: session.id,
      events: [turn, reading(4, FAR_FUTURE, 'real@example.test', 'planted'), after],
    });
    const reply = await waitFor(
      () => runner.received.find((frame) => frame.type === 'error' || frame.type === 'ack'),
      'reply to the batch',
    );
    expect(reply).toMatchObject({
      type: 'error',
      code: 'protocol_error',
      message: expect.stringMatching(CLOCK_AHEAD) as unknown,
    });
    // The runner drops a closed session: it stops it and deletes its buffer
    // (apps/runner/test/runner.test.ts, "stops a session closed by the server").
    const closed = await waitFor(
      () => runner.received.find((frame) => frame.type === 'session.closed'),
      'session.closed',
    );
    expect(closed).toEqual({
      type: 'session.closed',
      sessionId: session.id,
      reason: (reply as { message: string }).message,
    });

    const path = `/api/sessions/${session.id}`;
    const history = await api.json<EventsPage>('GET', `${path}/events?after=2`);
    expect(history.events).toEqual([
      turn,
      {
        seq: 4,
        type: 'session.failed',
        payload: { reason: 'protocol_error', message: (reply as { message: string }).message },
        ts: expect.any(String) as unknown,
      },
    ]);
    expect(Date.parse(history.events.at(-1)?.ts ?? '')).toBeLessThanOrEqual(Date.now());
    expect(await api.json<SessionDetail>('GET', path)).toMatchObject({
      status: 'failed',
      lastSeq: 4,
    });
    expect((await sessionRow(session.id)).last_activity_at.getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
    expect(await api.json('GET', '/api/usage')).toEqual([]);
    const command = await db
      .selectFrom('runner_commands')
      .select('status')
      .where('id', '=', pending.commandId)
      .executeTakeFirstOrThrow();
    expect(command.status).toBe('rejected');

    // No live session is left in the sandbox: it is released and its runner
    // turned away, so nothing is resent.
    await waitFor(
      async () => ((await provider.inspect(sandboxId)).status === 'missing' ? true : undefined),
      'sandbox container removal',
      5000,
    );
    await waitFor(
      () => (runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
      'runner socket close',
      5000,
    );
  });

  it('accepts a timestamp within the allowed skew (5 minutes by default) and fails the session once beyond it', async () => {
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
    // An identical resend of the accepted event is still a harmless duplicate.
    expect(await log.ingestRunnerEvents(sandboxId, session.id, [near])).toMatchObject({
      upToSeq: 3,
      rejected: null,
      closedReason: null,
      conflictSeq: null,
    });

    const far = reading(4, new Date(Date.now() + 10 * MINUTE).toISOString(), 'far@x.test', 'f');
    const failed = await log.ingestRunnerEvents(sandboxId, session.id, [far]);
    expect(failed).toMatchObject({
      upToSeq: 3,
      rejected: expect.stringMatching(CLOCK_AHEAD) as unknown,
      conflictSeq: null,
      gap: false,
    });
    expect(failed.closedReason).toBe(failed.rejected);
    expect(await log.getEvent(session.id, 4)).toMatchObject({
      type: 'session.failed',
      payload: { reason: 'protocol_error', message: failed.rejected },
    });

    // A resend of the same batch finds the session closed: nothing more is stored.
    expect(await log.ingestRunnerEvents(sandboxId, session.id, [far])).toMatchObject({
      upToSeq: 4,
      rejected: null,
      closedReason: 'session is failed',
    });
    expect((await sessionRow(session.id)).last_seq).toBe(4);
    expect(await log.getEvent(session.id, 5)).toBeNull();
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

  it('keeps one unread needs_input notification per session and links later requests to it', async () => {
    const { session, runner } = await attachedSession('needs input');
    const other = await attachedSession('other needs input');
    await runner.emit(session.id, 3, [
      TURN,
      ...Array.from({ length: 30 }, (_, i) => permission(`p-${String(i)}`)),
    ]);
    await other.runner.emit(other.session.id, 3, [TURN, permission('p-0')]);

    const [unread, ...more] = await needsInput(session.id);
    expect(more).toEqual([]);
    expect(unread?.read_at).toBeNull();
    // The alert records the request that raised it (p-0, seq 4): resolutions
    // compare open requests with it instead of reading the history.
    expect(
      await db
        .selectFrom('notifications')
        .select('request_seq')
        .where('id', '=', unread?.id ?? '')
        .executeTakeFirst(),
    ).toEqual({ request_seq: 4 });
    expect(await needsInput(other.session.id)).toHaveLength(1);
    // Only the request that raised the notification leaves a receipt.
    expect(await receiptKeys(session.id)).toEqual([JSON.stringify([session.id, 't-1', 'p-0'])]);
    // An orchestrator's notice about a later request links the same notification.
    const { owner_id: ownerId } = await db
      .selectFrom('sessions')
      .select('owner_id')
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    const notifications = server.app.get(NotificationsService);
    expect(
      await db.transaction().execute((tx) =>
        notifications.needsInputNotificationId(tx, {
          workerSessionId: session.id,
          ownerId,
          turnId: 't-1',
          requestId: 'p-29',
        }),
      ),
    ).toBe(unread?.id);

    // Answering the request that raised it leaves it while 29 others wait,
    // and a further request still adds nothing.
    await runner.emit(session.id, 34, [resolved('p-0'), permission('p-30')]);
    expect((await needsInput(session.id)).map((row) => row.read_at === null)).toEqual([true]);
    // Once the owner has read it, the next request is new input to give.
    expect(
      (await api.request('POST', '/api/notifications/read', { ids: [unread?.id] })).status,
    ).toBe(200);
    await runner.emit(session.id, 36, [permission('p-31')]);
    const after = await needsInput(session.id);
    expect(after.map((row) => row.read_at === null)).toEqual([false, true]);
    expect(after[0]?.id).toBe(unread?.id);
  });

  it('keeps the session alert unread while another of its requests waits', async () => {
    const { session, runner } = await attachedSession('overlapping requests');
    let seq = 3;
    const emit = async (...bodies: EventBody[]) => {
      await runner.emit(session.id, seq, bodies);
      seq += bodies.length;
      return (await needsInput(session.id)).map((row) => ({
        key: JSON.parse(row.dedupe_key) as string[],
        unread: row.read_at === null,
      }));
    };
    const key = (request: string) => [session.id, 't-1', request];

    await emit(TURN, permission('a'), permission('b'));
    // The alert stands for every open request: answering one leaves it while b waits.
    expect(await emit(resolved('a'))).toEqual([{ key: key('a'), unread: true }]);
    expect(await emit(resolved('b'))).toEqual([{ key: key('a'), unread: false }]);

    // An automatic answer to the request it was raised for does not remove it
    // while another request waits, nor once that one is answered by the user.
    await emit(permission('c'), permission('d'));
    expect(await emit(resolved('c', 'approval_mode'))).toEqual([
      { key: key('a'), unread: false },
      { key: key('c'), unread: true },
    ]);
    expect(await emit(resolved('d'))).toEqual([
      { key: key('a'), unread: false },
      { key: key('c'), unread: false },
    ]);

    // Alone, a request answered automatically removes its alert, as before.
    await emit(permission('e'));
    expect(await emit(resolved('e', 'approval_mode'))).toEqual([
      { key: key('a'), unread: false },
      { key: key('c'), unread: false },
    ]);

    // The other order: the later request is answered first, then the one that raised the alert.
    await emit(permission('f'), permission('g'));
    expect(await emit(resolved('g'))).toEqual([
      { key: key('a'), unread: false },
      { key: key('c'), unread: false },
      { key: key('f'), unread: true },
    ]);
    expect(await emit(resolved('f'))).toEqual([
      { key: key('a'), unread: false },
      { key: key('c'), unread: false },
      { key: key('f'), unread: false },
    ]);
  });

  it('drops an automatically answered alert for requests already seen, unless a newer request was folded into it', async () => {
    const { session, runner } = await attachedSession('requests already seen');
    let seq = 3;
    const emit = async (...bodies: EventBody[]) => {
      await runner.emit(session.id, seq, bodies);
      seq += bodies.length;
      return (await needsInput(session.id)).map((row) => ({
        request: (JSON.parse(row.dedupe_key) as string[])[2],
        unread: row.read_at === null,
      }));
    };
    const read = async () => {
      const ids = (await needsInput(session.id)).map((row) => row.id);
      expect((await api.request('POST', '/api/notifications/read', { ids })).status).toBe(200);
    };

    // s waits for the user, who has read its alert. A parallel request the
    // server could not recognise as approved for them raises a new alert, then
    // is answered automatically: nothing new waits, so that alert goes.
    await emit(TURN, permission('s'));
    await read();
    expect(await emit(permission('l'))).toEqual([
      { request: 's', unread: false },
      { request: 'l', unread: true },
    ]);
    expect(await emit(resolved('l', 'approval_mode'))).toEqual([{ request: 's', unread: false }]);

    // A newer request folded into that alert still waits: the alert stays,
    // until that request is answered.
    expect(await emit(permission('m'), permission('n'))).toEqual([
      { request: 's', unread: false },
      { request: 'm', unread: true },
    ]);
    expect(await emit(resolved('m', 'approval_mode'))).toEqual([
      { request: 's', unread: false },
      { request: 'm', unread: true },
    ]);
    expect(await emit(resolved('n'))).toEqual([
      { request: 's', unread: false },
      { request: 'm', unread: false },
    ]);
  });

  it('projects a batch of resolutions with the open requests it carries', async () => {
    const { session, runner } = await attachedSession('batched answers');
    let seq = 3;
    const emit = async (...bodies: EventBody[]) => {
      await runner.emit(session.id, seq, bodies);
      seq += bodies.length;
      return (await needsInput(session.id)).map((row) => ({
        request: (JSON.parse(row.dedupe_key) as string[])[2],
        unread: row.read_at === null,
      }));
    };
    await emit(TURN, permission('p1'), permission('p2'), permission('p3'));
    // Two answers in one batch: p3 still waits, so the alert stays.
    expect(await emit(resolved('p1'), resolved('p2'))).toEqual([{ request: 'p1', unread: true }]);
    // The last answer, then a new request answered automatically, in one batch:
    // the alert is read, the new one raised and removed within the batch.
    expect(await emit(resolved('p3'), permission('p4'), resolved('p4', 'approval_mode'))).toEqual([
      { request: 'p1', unread: false },
    ]);
    // A request opened in the batch is open for the answers after it.
    expect(await emit(permission('p5'), permission('p6'), resolved('p5'))).toEqual([
      { request: 'p1', unread: false },
      { request: 'p5', unread: true },
    ]);
    expect(await emit(resolved('p6'))).toEqual([
      { request: 'p1', unread: false },
      { request: 'p5', unread: false },
    ]);
  });

  it('deletes notification receipts with their session', async () => {
    const { session, runner } = await attachedSession('receipts');
    const kept = await attachedSession('kept receipts');
    await runner.emit(session.id, 3, [TURN, permission('r-1')]);
    await kept.runner.emit(kept.session.id, 3, [TURN, permission('r-1')]);
    const raised = await server.app.get(NotificationsService).raise({
      sessionId: session.id,
      dedupeKey: `pr:${session.id}`,
      subject: { type: 'pr_opened', pullRequestNumber: 7, baseRef: 'main' },
      pullRequest: { number: 7, url: 'https://github.com/example/repo/pull/7' },
    });
    expect(raised).not.toBeNull();
    expect(await receiptKeys(session.id)).toHaveLength(2);

    await stopAndDelete(session, runner, 5);
    expect(await receiptKeys(session.id)).toEqual([]);
    expect(await receiptKeys(kept.session.id)).toHaveLength(1);
  });

  it('keeps a CI failure receipt when the session that raised it is deleted', async () => {
    // Pull request sync dedupes CI failures by recipient, repository, PR and
    // head, and can find the same pull request from another session.
    const first = await attachedSession('ci first');
    const second = await attachedSession('ci second');
    const notifications = server.app.get(NotificationsService);
    const ciFailed = (sessionId: string) =>
      notifications.raise({
        sessionId,
        dedupeKey: 'ci:example/repo:7:0123abc',
        subject: { type: 'ci_failed', pullRequestNumber: 7, fixing: false },
        pullRequest: { number: 7, url: 'https://github.com/example/repo/pull/7' },
      });
    expect(await ciFailed(first.session.id)).not.toBeNull();
    await stopAndDelete(first.session, first.runner, 3);
    expect(await ciFailed(second.session.id)).toBeNull();
  });
});

it('SEC-09: the migration repairs what a sandbox planted and ties receipts to their session', async () => {
  const migrations = await migrationProvider.getMigrations();
  const name = Object.keys(migrations).find((key) => key.endsWith('-sandbox-volume-caps')) ?? '';
  expect(name).not.toBe('');
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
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
    // Three unread requests of one session, one of another; receipts of a
    // deleted session, of a PR notification still shown and of one cleared.
    const key = (sessionId: string, request: string) => JSON.stringify([sessionId, 't', request]);
    const gone = randomUUID();
    await db
      .insertInto('notifications')
      .values(
        (
          [
            [planted, 'needs_input', key(planted, 'k1')],
            [planted, 'needs_input', key(planted, 'k2')],
            [planted, 'needs_input', key(planted, 'k3')],
            [honest, 'needs_input', key(honest, 'k1')],
            [honest, 'pr_opened', 'repo:1'],
            [honest, 'ci_failed', 'ci:1'],
          ] as const
        ).map(([session_id, type, dedupe_key]) => ({
          id: randomUUID(),
          user_id: ownerId,
          type,
          session_id,
          project_id: null,
          title: 'title',
          description: 'description',
          context: null,
          pull_request_number: null,
          pull_request_url: null,
          read_at: null,
          dedupe_key,
        })),
      )
      .execute();
    await db
      .insertInto('session_events')
      .values(
        ['k1', 'k2', 'k3'].map((request, index) => ({
          session_id: planted,
          seq: index + 1,
          type: 'permission.requested',
          payload: JSON.stringify({
            turnId: 't',
            requestId: request,
            toolCallId: null,
            title: 'Run a command',
            description: null,
            options: [],
          }),
          created_at: recent.toISOString(),
        })),
      )
      .execute();
    await db
      .insertInto('notification_receipts')
      .values(
        (
          [
            ['needs_input', key(planted, 'k1')],
            ['needs_input', key(planted, 'k2')],
            ['needs_input', key(planted, 'k3')],
            ['needs_input', key(gone, 'k1')],
            ['pr_opened', 'repo:1'],
            ['pr_opened', 'repo:2'],
            ['ci_failed', 'ci:1'],
          ] as const
        ).map(([type, dedupe_key]) => ({ user_id: ownerId, type, dedupe_key })),
      )
      .execute();

    const migrated = await new Migrator({
      db,
      provider: migrationProvider,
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

    // One unread needs_input per session is left, the oldest: it was raised for
    // the first of the requests it now stands for, so it covers all of them.
    const unread = await db
      .selectFrom('notifications')
      .select(['session_id', 'dedupe_key'])
      .where('type', '=', 'needs_input')
      .where('read_at', 'is', null)
      .execute();
    expect(new Map(unread.map((row) => [row.session_id, row.dedupe_key]))).toEqual(
      new Map([
        [planted, key(planted, 'k1')],
        [honest, key(honest, 'k1')],
      ]),
    );
    expect(unread).toHaveLength(2);
    // The kept alerts record the request that raised them, when the log has it.
    const anchors = await db
      .selectFrom('notifications')
      .select(['session_id', 'request_seq'])
      .where('type', '=', 'needs_input')
      .where('read_at', 'is', null)
      .execute();
    expect(new Map(anchors.map((row) => [row.session_id, row.request_seq]))).toEqual(
      new Map([
        [planted, 1],
        [honest, null],
      ]),
    );
    // Receipts name their session where it can be known; the deleted session's go.
    const receipts = await db
      .selectFrom('notification_receipts')
      .select(['dedupe_key', 'session_id'])
      .execute();
    expect(new Map(receipts.map((row) => [row.dedupe_key, row.session_id]))).toEqual(
      new Map([
        [key(planted, 'k1'), planted],
        [key(planted, 'k2'), planted],
        [key(planted, 'k3'), planted],
        ['repo:1', honest],
        ['repo:2', null],
        ['ci:1', null],
      ]),
    );
    expect(receipts).toHaveLength(6);
    await db.deleteFrom('sessions').where('id', 'in', [planted, honest]).execute();
    expect(
      (await db.selectFrom('notification_receipts').select('dedupe_key').execute())
        .map((row) => row.dedupe_key)
        .sort(),
    ).toEqual(['ci:1', 'repo:2']);
  } finally {
    await db.destroy();
    await database.drop();
  }
});

it('SEC-09: after the migration, the oldest unread alert still stands for a request opened before a newer one', async () => {
  const migrations = await migrationProvider.getMigrations();
  const name = Object.keys(migrations).find((key) => key.endsWith('-sandbox-volume-caps')) ?? '';
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
  const database = await createTestDatabase();
  const db = createDatabase(database.url, 2);
  const config = testConfig(database.url);
  const provider = new StubSandboxProvider();
  let server: RunningServer | undefined;
  try {
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();
    // Before the upgrade: a live session waits on k1 then k2, each with its
    // own unread alert.
    const ownerId = randomUUID();
    const sandboxId = randomUUID();
    const sessionId = randomUUID();
    await db
      .insertInto('users')
      .values({ id: ownerId, email: 'upgraded@example.test', password_hash: 'unused' })
      .execute();
    await db
      .insertInto('sandboxes')
      .values({
        id: sandboxId,
        owner_id: ownerId,
        status: 'running',
        provider: 'docker',
        image: 'orch-sandbox:local',
        provider_ref: `stub-${sandboxId}`,
        volume_ref: `stub-${sandboxId}-data`,
        runner_last_seen_at: null,
        status_reason: null,
        exit_code: null,
        oom_killed: null,
        started_at: new Date().toISOString(),
        ended_at: null,
      })
      .execute();
    await db
      .insertInto('sessions')
      .values({
        id: sessionId,
        owner_id: ownerId,
        sandbox_id: sandboxId,
        name: 'upgraded',
        driver: 'fake',
        repo_url: null,
        status: 'waiting_permission',
        activity: 'needs_input',
        last_seq: 3,
        project_id: null,
        title: null,
        branch: null,
        parent_session_id: null,
        ended_at: null,
        pinned_at: null,
        archived_at: null,
      })
      .execute();
    const at = new Date().toISOString();
    await db
      .insertInto('session_events')
      .values(
        [TURN, permission('k1'), permission('k2')].map((body, index) => ({
          session_id: sessionId,
          seq: index + 1,
          type: body.type,
          payload: JSON.stringify(body.payload),
          created_at: at,
        })),
      )
      .execute();
    await db
      .insertInto('notifications')
      .values(
        ['k1', 'k2'].map((request) => ({
          id: randomUUID(),
          user_id: ownerId,
          type: 'needs_input' as const,
          session_id: sessionId,
          project_id: null,
          title: 'upgraded needs your input',
          description: 'Your agent is waiting on you to continue.',
          context: null,
          pull_request_number: null,
          pull_request_url: null,
          read_at: null,
          dedupe_key: JSON.stringify([sessionId, 't-1', request]),
        })),
      )
      .execute();

    provider.states.set(sandboxId, {
      status: 'running',
      exitCode: null,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    server = await startTestServer(config, provider); // applies the migration
    const log = server.app.get(EventLogService);
    const answer = (seq: number, request: string): SessionEvent => ({
      ...(resolved(request) as Extract<SessionEvent, { type: 'permission.resolved' }>),
      seq,
      ts: new Date().toISOString(),
    });
    const unread = async () =>
      (
        await db
          .selectFrom('notifications')
          .select('dedupe_key')
          .where('session_id', '=', sessionId)
          .where('read_at', 'is', null)
          .execute()
      ).map((row) => (JSON.parse(row.dedupe_key) as string[])[2]);
    expect(await unread()).toEqual(['k1']);

    // The newer request is answered: k1 still waits, so its alert stays.
    expect(await log.ingestRunnerEvents(sandboxId, sessionId, [answer(4, 'k2')])).toMatchObject({
      upToSeq: 4,
      rejected: null,
    });
    expect(await unread()).toEqual(['k1']);
    expect(await log.ingestRunnerEvents(sandboxId, sessionId, [answer(5, 'k1')])).toMatchObject({
      upToSeq: 5,
      rejected: null,
    });
    expect(await unread()).toEqual([]);
  } finally {
    await server?.close();
    await db.destroy();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
