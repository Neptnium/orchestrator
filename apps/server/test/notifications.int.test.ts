import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type EventBody,
  MAX_STORED_NOTIFICATIONS,
  type Me,
  type Notification,
  type NotificationCounts,
  type NotificationFrame,
  NotificationFrameSchema,
  type NotificationList,
  NotificationListSchema,
  type Project,
  type PushMessage,
  PushMessageSchema,
  type PushSubscriptionInfo,
  type PushSubscriptionRequest,
  type SessionDetail,
  type WebPushPublicKey,
  WebPushPublicKeySchema,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/auth.service.js';
import { hashPassword } from '../src/auth/password.js';
import { type BusTopic, EVENT_BUS, type EventBus } from '../src/bus/event-bus.js';
import type { AppConfig } from '../src/config/config.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { readEnvironmentKeys } from '../src/environment/environment-cipher.js';
import { loadPushConfig } from '../src/notifications/push-config.js';
import {
  generateVapid,
  MAX_PUSH_PLAINTEXT_BYTES,
  openVapid,
  sealVapid,
} from '../src/notifications/push-crypto.js';
import {
  NotificationsService,
  type RaiseNotification,
} from '../src/notifications/notifications.service.js';
import { PushEndpointRejected, PushTransport } from '../src/notifications/push-transport.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const CENTRE = '/api/notifications';
const PUSH = '/api/push';
const cleanups: (() => Promise<void>)[] = [];
let server: RunningServer;
let db: Db;
let provider: StubSandboxProvider;
let config: AppConfig;
let owner: ApiClient;
let service: NotificationsService;
let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeEach(async () => {
  database = await createTestDatabase();
  cleanups.push(database.drop);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/**
 * Starts a server.
 * @param environmentKey - `ORCH_ENVIRONMENT_KEY`, which turns Web Push on.
 * @param env - Other variables.
 */
async function start(environmentKey?: string, env: Record<string, string> = {}) {
  config = testConfig(database.url, {
    ...(environmentKey === undefined ? {} : { ORCH_ENVIRONMENT_KEY: environmentKey }),
    ...env,
  });
  const blobDir = config.blob.dir;
  cleanups.push(() => rm(blobDir, { recursive: true, force: true }));
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  const running = server;
  cleanups.push(() => running.close());
  db = server.app.get<Db>(DATABASE);
  service = server.app.get(NotificationsService);
  owner = new ApiClient(server.url);
  expect((await owner.login()).status).toBe(200);
}

async function loginOther(): Promise<ApiClient> {
  const email = 'other@example.com';
  const password = randomUUID();
  await db
    .insertInto('users')
    .values({
      id: randomUUID(),
      email,
      password_hash: await hashPassword(password),
    })
    .execute();
  const api = new ApiClient(server.url);
  expect((await api.login(email, password)).status).toBe(200);
  return api;
}

function createSession(client = owner): Promise<SessionDetail> {
  return client.json<SessionDetail>('POST', '/api/sessions', { name: 'Worker session' });
}

function prEvent(sessionId: string, dedupeKey = 'repo:42'): RaiseNotification {
  return {
    sessionId,
    dedupeKey,
    subject: { type: 'pr_opened', pullRequestNumber: 42, baseRef: 'main' },
    pullRequest: { number: 42, url: 'https://github.com/example/repo/pull/42' },
  };
}

async function openStream(client = owner) {
  const controller = new AbortController();
  const response = await fetch(`${server.url}${CENTRE}/stream`, {
    headers: { cookie: client.cookieHeader, 'Last-Event-ID': '100000' },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  if (response.body === null) throw new Error('Missing stream response body');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const frames: (NotificationList | NotificationFrame)[] = [];
  let ended = false;
  const consume = (async () => {
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        return;
      }
      buffer += value;
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const [name, data] = buffer.slice(0, boundary).split('\n');
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        if (data === undefined) continue;
        const json: unknown = JSON.parse(data.slice('data: '.length));
        if (name === 'event: snapshot') frames.push(NotificationListSchema.parse(json));
        else if (name === 'event: notification') frames.push(NotificationFrameSchema.parse(json));
        else throw new Error('Unexpected notification stream frame');
      }
    }
  })().catch((error: unknown) => {
    if (!controller.signal.aborted) throw error;
  });
  cleanups.push(async () => {
    controller.abort();
    await consume;
  });
  const next = (index: number, timeout = 3000) =>
    waitFor(() => frames[index], `notification stream frame ${index.toString()}`, timeout);
  return { next, frames, ended: () => ended };
}

const permissionRequest: EventBody = {
  type: 'permission.requested',
  payload: {
    turnId: 'turn-test',
    requestId: 'perm-test',
    toolCallId: null,
    title: 'Private permission details',
    description: 'Private tool input',
    options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
  },
};

describe('notification centre', () => {
  it('projects runner permission requests and resolution, with no tool details or duplicates', async () => {
    await start();
    const project = await owner.json<Project>('POST', '/api/projects', {
      name: 'Example project',
      repoUrl: 'https://example.com/team/project.git',
      defaultBranch: 'main',
    });
    const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
      name: 'Worker session',
      title: 'Review workspace changes',
      projectId: project.id,
    });
    await waitForSandboxStart(owner, session.id);
    const sandboxId = session.sandboxId ?? '';
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => runner.close());
    await runner.connect();
    const attach = await runner.nextCommand('session.attach');
    const stream = await openStream();
    expect(await stream.next(0)).toEqual({
      notifications: [],
      unreadCount: 0,
      total: 0,
      hasMore: false,
    });
    // Without an explicit approval mode, even a read tool can ask the user.
    await runner.emit(session.id, attach.nextSeq, [
      {
        type: 'tool.call',
        payload: {
          turnId: 'turn-test',
          toolCallId: 'manual-read',
          name: 'tool',
          title: 'Read',
          kind: 'read',
          input: {},
        },
      },
    ]);
    const [request] = await runner.emit(session.id, attach.nextSeq + 1, [
      {
        ...permissionRequest,
        payload: { ...permissionRequest.payload, toolCallId: 'manual-read' },
      },
    ]);
    if (request === undefined) throw new Error('Missing runner event');
    const notification = NotificationFrameSchema.parse(await stream.next(1)).notification;
    expect(notification).toMatchObject({
      type: 'needs_input',
      sessionId: session.id,
      projectId: project.id,
      context: 'Example project · Review workspace changes',
      title: 'Worker session needs your input',
      description: 'Your agent is waiting on you to continue.',
      readAt: null,
    });
    runner.send({ type: 'events', sessionId: session.id, events: [request] });
    await runner.emit(session.id, request.seq + 1, [
      permissionRequest,
      {
        type: 'permission.resolved',
        payload: {
          turnId: 'turn-test',
          requestId: 'perm-test',
          decision: 'allow',
          optionId: 'allow',
          source: 'user',
        },
      },
    ]);
    const resolved = NotificationFrameSchema.parse(await stream.next(2));
    expect(resolved).toMatchObject({
      total: 1,
      unreadCount: 0,
      notification: { id: notification.id },
    });
    expect(resolved.notification.readAt).not.toBeNull();
    expect((await owner.json<NotificationList>('GET', CENTRE)).notifications).toHaveLength(1);
    const second: EventBody = {
      ...permissionRequest,
      payload: { ...permissionRequest.payload, requestId: 'second' },
    };
    await runner.emit(session.id, request.seq + 3, [
      second,
      {
        type: 'turn.completed',
        payload: { turnId: 'turn-test', stopReason: 'cancelled', usage: null },
      },
    ]);
    const cancelled = NotificationFrameSchema.parse(await stream.next(3));
    expect(cancelled).toMatchObject({
      total: 2,
      unreadCount: 0,
      notification: { type: 'needs_input' },
    });
    expect(cancelled.notification.readAt).not.toBeNull();
    await runner.emit(session.id, request.seq + 5, [
      {
        ...permissionRequest,
        payload: { ...permissionRequest.payload, requestId: 'stopping' },
      },
    ]);
    const beforeStop = NotificationFrameSchema.parse(await stream.next(4));
    expect(beforeStop.unreadCount).toBe(1);
    expect((await owner.request('POST', `/api/sessions/${session.id}/stop`)).status).toBe(202);
    const stopping = NotificationFrameSchema.parse(await stream.next(5));
    expect(stopping.unreadCount).toBe(0);
    expect(stopping.notification.id).toBe(beforeStop.notification.id);
    expect(stopping.notification.readAt).not.toBeNull();
    await runner.nextCommand('session.detach');
    await runner.emit(session.id, request.seq + 6, [
      {
        type: 'session.detached',
        payload: { reason: 'stop_requested' },
      },
    ]);
  });

  it('scopes pagination, marking read, clearing and streams to the owner', async () => {
    await start();
    const other = await loginOther();
    const outsider = new ApiClient(server.url);
    const session = await createSession();
    const otherSession = await createSession(other);
    const otherRow = await service.raise(prEvent(otherSession.id));
    const stream = await openStream(other);
    expect(await stream.next(0)).toMatchObject({
      total: 1,
      unreadCount: 1,
      notifications: [otherRow],
    });
    const pr = await service.raise(prEvent(session.id));
    const ci = await service.raise({
      ...prEvent(session.id),
      dedupeKey: 'pr42-head1',
      subject: { type: 'ci_failed', pullRequestNumber: 42, fixing: true },
    });
    const review = await service.raise({
      ...prEvent(session.id),
      dedupeKey: 'run1',
      subject: {
        type: 'review_completed',
        pullRequestNumber: 42,
        verdict: 'approved',
        commentCount: 0,
      },
    });
    if (pr === null || ci === null || review === null || otherRow === null)
      throw new Error('Missing fixture notification');

    expect(await owner.json<NotificationList>('GET', CENTRE + '?limit=2')).toEqual({
      total: 3,
      unreadCount: 3,
      notifications: [review, ci],
      hasMore: true,
    });
    expect(await owner.json<NotificationList>('GET', CENTRE + `?limit=2&before=${ci.id}`)).toEqual({
      total: 3,
      unreadCount: 3,
      notifications: [pr],
      hasMore: false,
    });
    expect(
      await owner.json<NotificationList>('GET', CENTRE + `?before=${otherRow.id}`),
    ).toMatchObject({
      total: 3,
      notifications: [],
    });
    expect((await owner.request('GET', CENTRE + '?limit=101')).status).toBe(400);
    expect((await outsider.request('GET', CENTRE + '/stream')).status).toBe(401);
    expect((await outsider.request('GET', CENTRE)).status).toBe(401);
    expect(
      (await owner.request('POST', CENTRE + '/read', { all: true, ids: [pr.id] })).status,
    ).toBe(400);
    expect(
      await owner.json<NotificationCounts>('POST', CENTRE + '/read', {
        ids: [pr.id, otherRow.id, randomUUID()],
      }),
    ).toEqual({ total: 3, unreadCount: 2 });
    expect(await owner.json<NotificationCounts>('POST', CENTRE + '/read', { all: true })).toEqual({
      total: 3,
      unreadCount: 0,
    });
    expect((await owner.request('DELETE', CENTRE)).status).toBe(204);
    expect(await owner.json<NotificationList>('GET', CENTRE)).toMatchObject({
      total: 0,
      unreadCount: 0,
    });
    expect(await other.json<NotificationList>('GET', CENTRE)).toMatchObject({
      total: 1,
      unreadCount: 1,
    });
    expect(stream.frames).toHaveLength(1);
    expect(await service.raise(prEvent(session.id))).toBeNull();
  });

  it('recovers missed signals from Postgres, sends snapshots for bulk changes, and closes on logout', async () => {
    await start();
    const session = await createSession();
    const stream = await openStream();
    expect(await stream.next(0)).toMatchObject({ total: 0 });
    const bus = server.app.get<EventBus>(EVENT_BUS);
    const ownerId = (await owner.json<Me>('GET', '/api/auth/me')).id;
    const forward = bus.publish.bind(bus);
    const publish = vi.spyOn(bus, 'publish').mockImplementation((topic, signal) => {
      if (topic !== 'notifications.changed') forward<BusTopic>(topic, signal);
    });
    const first = await service.raise(prEvent(session.id, 'first'));
    expect(publish).toHaveBeenCalledWith('notifications.changed', { userId: ownerId });
    // The fallback reads Postgres every 30 seconds.
    expect(await stream.next(1, 35_000)).toMatchObject({ total: 1, notification: first });
    publish.mockRestore();
    const second = await service.raise(prEvent(session.id, 'second'));
    expect(await stream.next(2)).toMatchObject({ total: 2, notification: second });
    expect(await owner.json<NotificationCounts>('POST', CENTRE + '/read', { all: true })).toEqual({
      total: 2,
      unreadCount: 0,
    });
    expect(await stream.next(3)).toMatchObject({
      total: 2,
      unreadCount: 0,
      notifications: [expect.anything(), expect.anything()],
    });
    expect((await owner.request('DELETE', CENTRE)).status).toBe(204);
    expect(await stream.next(4)).toMatchObject({ total: 0, unreadCount: 0, notifications: [] });
    expect((await owner.request('POST', '/api/auth/logout')).status).toBe(204);
    await waitFor(() => stream.ended() || undefined, 'stream closed on logout');
  }, 45_000);

  it('keeps only the newest 500 and runs the pg-boss retention repair', async () => {
    await start();
    const session = await createSession();
    const user = await owner.json<Me>('GET', '/api/auth/me');
    const inserted = await sql<{ id: string }>`
      insert into notifications (id, user_id, type, title, description, dedupe_key, session_id)
      select gen_random_uuid(), ${user.id}, 'pr_opened', 'PR opened', '', n::text, ${session.id}
      from generate_series(1, ${MAX_STORED_NOTIFICATIONS}) as n
      returning id
    `.execute(db);
    const recent = await service.raise(prEvent(session.id));
    expect(await owner.json<NotificationList>('GET', CENTRE + '?limit=1')).toMatchObject({
      total: MAX_STORED_NOTIFICATIONS,
      hasMore: true,
      notifications: [recent],
    });
    expect(
      await db
        .selectFrom('notifications')
        .where('id', '=', inserted.rows[0]?.id ?? '')
        .select('id')
        .executeTakeFirst(),
    ).toBeUndefined();

    await sql`
      insert into notifications (id, user_id, type, title, description, dedupe_key)
      values (gen_random_uuid(), ${user.id}, 'pr_opened', 'outside the service', '', 'repair-me')
    `.execute(db);
    await server.app.get(JobsService).send('notifications.retain', {});
    await waitFor(
      async () => (await service.counts(user.id)).total === MAX_STORED_NOTIFICATIONS || undefined,
      'retention job',
    );
  });
});

/** The Web Push sealing key a server derives from this `ORCH_ENVIRONMENT_KEY`. */
function derivedPushKey(environmentKey: string): Buffer {
  const key = loadPushConfig(readEnvironmentKeys(environmentKey, undefined), undefined).sealingKey;
  if (key === null) throw new Error('No derived key');
  return key;
}

function browserSubscription(ending: string): PushSubscriptionRequest {
  return {
    endpoint: `https://push.example.com/${ending}`,
    expirationTime: null,
    keys: {
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
}

describe('Web Push', () => {
  it.each([
    ['auto_approve', null, false],
    ['approve_for_me', 'read', false],
    ['auto', 'edit', false],
    ['auto', 'edit', true],
  ] as const)(
    'suppresses auto-approved permissions in %s with tool %s and a configuration change %s',
    async (approvalMode, kind, configure) => {
      await start(randomBytes(32).toString('base64url'));
      const transport = server.app.get(PushTransport);
      vi.spyOn(transport, 'validate').mockResolvedValue(undefined);
      const send = vi.spyOn(transport, 'send').mockResolvedValue(201);
      await owner.json('POST', PUSH + '/subscriptions', browserSubscription('automatic'));
      const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
        name: 'Automatic approvals',
        ...(configure ? {} : { approvalMode }),
      });
      const sandboxId = session.sandboxId ?? '';
      await waitForSandboxStart(owner, session.id);
      const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
      cleanups.push(() => runner.close());
      await runner.connect([], ['session.configure', 'approval_modes']);
      const attach = await runner.nextCommand('session.attach');

      let seq = attach.nextSeq;
      if (configure) {
        expect(
          (await owner.request('POST', `/api/sessions/${session.id}/config`, { approvalMode }))
            .status,
        ).toBe(202);
        const command = await runner.nextCommand('session.configure');
        await runner.emit(session.id, seq++, [
          {
            type: 'session.configured',
            payload: { commandId: command.commandId, model: null, effort: null, approvalMode },
          },
        ]);
      }
      if (kind !== null) {
        await runner.emit(session.id, seq++, [
          {
            type: 'tool.call',
            payload: {
              turnId: 'turn-test',
              toolCallId: 'call',
              name: 'tool',
              title: 'Tool',
              kind,
              input: {},
            },
          },
        ]);
      }
      await runner.emit(session.id, seq++, [
        {
          ...permissionRequest,
          payload: { ...permissionRequest.payload, toolCallId: kind === null ? null : 'call' },
        },
      ]);
      expect(await owner.json<NotificationList>('GET', CENTRE)).toMatchObject({ total: 0 });
      await runner.emit(session.id, seq, [
        {
          type: 'permission.resolved',
          payload: {
            turnId: 'turn-test',
            requestId: 'perm-test',
            decision: 'allow',
            optionId: 'allow',
            source: 'approval_mode',
          },
        },
      ]);

      expect(await owner.json<NotificationList>('GET', CENTRE)).toMatchObject({ total: 0 });
      expect(await db.selectFrom('notification_receipts').select('dedupe_key').execute()).toEqual(
        [],
      );
      const queued = await sql<{ exists: boolean }>`select exists(
      select 1 from pgboss.job where name = 'notifications.push'
    )`.execute(db);
      expect(queued.rows[0]?.exists).toBe(false);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(['session.configure', 'approval_modes'] as const)(
    'notifies for a permission request when the runner announces only %s',
    async (capability) => {
      await start(randomBytes(32).toString('base64url'));
      const transport = server.app.get(PushTransport);
      vi.spyOn(transport, 'validate').mockResolvedValue(undefined);
      const send = vi.spyOn(transport, 'send').mockResolvedValue(201);
      await owner.json('POST', PUSH + '/subscriptions', browserSubscription('compatibility'));
      const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
        name: 'Compatibility worker',
        approvalMode: 'auto_approve',
      });
      const sandboxId = session.sandboxId ?? '';
      await waitForSandboxStart(owner, session.id);
      const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
      cleanups.push(() => runner.close());
      await runner.connect([], [capability]);
      const attach = await runner.nextCommand('session.attach');
      expect(attach.approvalMode).toBeUndefined();

      await runner.emit(session.id, attach.nextSeq, [permissionRequest]);

      expect(await owner.json<NotificationList>('GET', CENTRE)).toMatchObject({
        total: 1,
        unreadCount: 1,
        notifications: [{ type: 'needs_input', sessionId: session.id }],
      });
      const payload = await waitFor(() => send.mock.calls[0]?.[1], 'push for manual permission');
      expect(PushMessageSchema.parse(JSON.parse(payload.toString()))).toMatchObject({
        type: 'needs_input',
        sessionId: session.id,
      });
    },
  );

  it('revokes push subscriptions on password reset and refuses a registration already in flight', async () => {
    await start(randomBytes(32).toString('base64url'));
    const other = await loginOther();
    const transport = server.app.get(PushTransport);
    const validate = vi.spyOn(transport, 'validate').mockResolvedValue(undefined);
    await owner.json('POST', PUSH + '/subscriptions', browserSubscription('revoked'));
    const retained = await other.json<PushSubscriptionInfo>(
      'POST',
      PUSH + '/subscriptions',
      browserSubscription('retained'),
    );
    const account = await owner.json<Me>('GET', '/api/auth/me');
    let enter: () => void = () => undefined;
    let resume: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    validate.mockImplementationOnce(async () => {
      enter();
      await resumed;
    });
    const stale = owner.request('POST', PUSH + '/subscriptions', browserSubscription('stale'));
    await entered;
    try {
      await server.app.get(AuthService).resetPassword(account.email, randomUUID());
    } finally {
      resume();
    }
    expect(await db.selectFrom('push_subscriptions').select('id').execute()).toEqual([
      { id: retained.id },
    ]);
    expect((await stale).status).toBe(401);
  });

  it('disables registration and leaves the database key table empty without ORCH_ENVIRONMENT_KEY', async () => {
    await start();
    expect(await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')).toEqual({
      publicKey: null,
    });
    expect(
      (await owner.request('POST', PUSH + '/subscriptions', browserSubscription('disabled')))
        .status,
    ).toBe(503);
    expect(await db.selectFrom('push_vapid_keys').selectAll().execute()).toEqual([]);
  });

  it('persists one VAPID identity, sealed with the derived key, across first use and restarts', async () => {
    const environmentKey = randomBytes(32).toString('base64');
    await start(environmentKey);
    expect(await db.selectFrom('push_vapid_keys').selectAll().execute()).toEqual([]);
    const keys = await Promise.all(
      Array.from({ length: 5 }, () => owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')),
    );
    expect(keys.every((item) => item.publicKey === keys[0]?.publicKey)).toBe(true);
    const dto = WebPushPublicKeySchema.parse(keys[0]);
    expect(dto.publicKey).not.toBeNull();
    const row = await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow();
    expect(row.sealed_with).toBe('environment_key');
    expect(
      openVapid(row.public_key, row.private_key_ciphertext, derivedPushKey(environmentKey))
        .publicKey,
    ).toBe(dto.publicKey);
    // A wrong main key never replaces the stored identity.
    await server.close();
    await start(randomBytes(32).toString('base64'));
    expect((await owner.request('GET', PUSH + '/public-key')).status).toBe(503);
    expect(await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow()).toEqual(
      row,
    );
    await server.close();
    await start(environmentKey);
    expect(await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')).toEqual(dto);
  });

  it('reseals a key stored before the rotation of ORCH_ENVIRONMENT_KEY', async () => {
    const former = randomBytes(32).toString('base64');
    await start(former);
    const dto = await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key');
    await server.close();
    const current = randomBytes(32).toString('base64');
    await start(current, { ORCH_ENVIRONMENT_PREVIOUS_KEYS: former });
    expect(await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')).toEqual(dto);
    const row = await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow();
    expect(
      openVapid(row.public_key, row.private_key_ciphertext, derivedPushKey(current)).publicKey,
    ).toBe(dto.publicKey);
  });

  describe('upgrade from ORCH_PUSH_ENCRYPTION_KEY', () => {
    /** Stores a VAPID key and a subscription as a server before the derivation did. */
    async function storeLegacy(retired: Buffer): Promise<string> {
      const identity = generateVapid();
      await db
        .insertInto('push_vapid_keys')
        .values({
          id: 1,
          public_key: identity.publicKey,
          private_key_ciphertext: sealVapid(identity, retired),
        })
        .execute();
      const me = await owner.json<Me>('GET', '/api/auth/me');
      const browser = browserSubscription('legacy');
      await db
        .insertInto('push_subscriptions')
        .values({
          id: randomUUID(),
          user_id: me.id,
          endpoint: browser.endpoint,
          p256dh: browser.keys.p256dh,
          auth: browser.keys.auth,
          revision: randomUUID(),
        })
        .execute();
      return identity.publicKey;
    }

    it('reseals the stored key with the derived key and keeps the subscriptions', async () => {
      const retired = randomBytes(32);
      await start();
      const publicKey = await storeLegacy(retired);
      expect(
        (await db.selectFrom('push_vapid_keys').select('sealed_with').executeTakeFirstOrThrow())
          .sealed_with,
      ).toBe('push_encryption_key');
      await server.close();
      const environmentKey = randomBytes(32).toString('base64');
      await start(environmentKey, { ORCH_PUSH_ENCRYPTION_KEY: retired.toString('base64url') });
      expect(await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')).toEqual({
        publicKey,
      });
      const row = await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow();
      expect(row.sealed_with).toBe('environment_key');
      expect(
        openVapid(row.public_key, row.private_key_ciphertext, derivedPushKey(environmentKey))
          .publicKey,
      ).toBe(publicKey);
      expect(await db.selectFrom('push_subscriptions').select('id').execute()).toHaveLength(1);
      // The retired variable is ignored from now on: removing it changes nothing.
      await server.close();
      await start(environmentKey);
      expect(await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')).toEqual({
        publicKey,
      });
      expect(await db.selectFrom('push_subscriptions').select('id').execute()).toHaveLength(1);
    });

    it.each([
      ['unset', undefined],
      ['a different key', randomBytes(32).toString('base64url')],
    ])(
      'replaces the VAPID pair and drops the subscriptions when the old key is %s',
      async (_case, retired) => {
        await start();
        const publicKey = await storeLegacy(randomBytes(32));
        await server.close();
        const environmentKey = randomBytes(32).toString('base64');
        await start(
          environmentKey,
          retired === undefined ? {} : { ORCH_PUSH_ENCRYPTION_KEY: retired },
        );
        const replaced = await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key');
        expect(replaced.publicKey).not.toBeNull();
        expect(replaced.publicKey).not.toBe(publicKey);
        const row = await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow();
        expect(row.sealed_with).toBe('environment_key');
        expect(
          openVapid(row.public_key, row.private_key_ciphertext, derivedPushKey(environmentKey))
            .publicKey,
        ).toBe(replaced.publicKey);
        expect(await db.selectFrom('push_subscriptions').select('id').execute()).toEqual([]);
      },
    );

    it('reseals a key a server of the previous version stored after this one started', async () => {
      // Rolling upgrade: the table was empty at start-up, then an old replica
      // answered the first public-key request with its own key.
      const retired = randomBytes(32);
      const environmentKey = randomBytes(32).toString('base64');
      await start(environmentKey, { ORCH_PUSH_ENCRYPTION_KEY: retired.toString('base64url') });
      const publicKey = await storeLegacy(retired);
      expect(await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')).toEqual({
        publicKey,
      });
      const row = await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow();
      expect(row.sealed_with).toBe('environment_key');
      expect(
        openVapid(row.public_key, row.private_key_ciphertext, derivedPushKey(environmentKey))
          .publicKey,
      ).toBe(publicKey);
      expect(await db.selectFrom('push_subscriptions').select('id').execute()).toHaveLength(1);
    });

    it('keeps Web Push off, and the stored key, without ORCH_ENVIRONMENT_KEY', async () => {
      const retired = randomBytes(32);
      await start();
      await storeLegacy(retired);
      const row = await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow();
      await server.close();
      await start(undefined, { ORCH_PUSH_ENCRYPTION_KEY: retired.toString('base64url') });
      expect(await owner.json<WebPushPublicKey>('GET', PUSH + '/public-key')).toEqual({
        publicKey: null,
      });
      expect(await db.selectFrom('push_vapid_keys').selectAll().executeTakeFirstOrThrow()).toEqual(
        row,
      );
      expect(await db.selectFrom('push_subscriptions').select('id').execute()).toHaveLength(1);
    });
  });

  it('protects registration, key replacement and owner-scoped unsubscription', async () => {
    await start(randomBytes(32).toString('base64url'));
    const other = await loginOther();
    const transport = server.app.get(PushTransport);
    const validate = vi.spyOn(transport, 'validate').mockResolvedValue(undefined);
    const browser = browserSubscription('one');
    const registered = await owner.json<PushSubscriptionInfo>(
      'POST',
      PUSH + '/subscriptions',
      browser,
    );
    expect(Object.keys(registered).sort()).toEqual(['createdAt', 'id']);
    expect(registered.id).toBeTypeOf('string');
    expect(registered.createdAt).toBeTypeOf('string');
    expect((await other.request('POST', PUSH + '/subscriptions', browser)).status).toBe(409);
    expect(
      (await other.request('POST', PUSH + '/unsubscribe', { endpoint: browser.endpoint })).status,
    ).toBe(204);
    const refreshed = browserSubscription('one');
    expect(
      await owner.json<PushSubscriptionInfo>('POST', PUSH + '/subscriptions', refreshed),
    ).toEqual(registered);
    expect(await db.selectFrom('push_subscriptions').select('p256dh').executeTakeFirst()).toEqual({
      p256dh: refreshed.keys.p256dh,
    });
    expect(
      (await owner.request('POST', PUSH + '/unsubscribe', { endpoint: browser.endpoint })).status,
    ).toBe(204);
    expect(await db.selectFrom('push_subscriptions').select('id').execute()).toEqual([]);

    const invalid = { ...browser, keys: { ...browser.keys, p256dh: 'B' + 'A'.repeat(86) } };
    expect((await owner.request('POST', PUSH + '/subscriptions', invalid)).status).toBe(400);
    validate.mockRejectedValueOnce(new PushEndpointRejected());
    expect((await owner.request('POST', PUSH + '/subscriptions', browser)).status).toBe(400);
    expect(await db.selectFrom('push_subscriptions').select('id').execute()).toEqual([]);
  });

  it('SEC-09: keeps the newest 10 subscriptions per user, and pushes a flood of requests in one session once', async () => {
    await start(randomBytes(32).toString('base64url'));
    const other = await loginOther();
    const transport = server.app.get(PushTransport);
    vi.spyOn(transport, 'validate').mockResolvedValue(undefined);
    const send = vi.spyOn(transport, 'send').mockResolvedValue(201);
    const theirs = await other.json<PushSubscriptionInfo>(
      'POST',
      PUSH + '/subscriptions',
      browserSubscription('theirs'),
    );
    const ours: string[] = [];
    for (let i = 0; i < 12; i++) {
      const registered = await owner.json<PushSubscriptionInfo>(
        'POST',
        PUSH + '/subscriptions',
        browserSubscription(`device-${String(i)}`),
      );
      ours.push(registered.id);
    }
    const ids = async () =>
      (await db.selectFrom('push_subscriptions').select('id').execute())
        .map((row) => row.id)
        .sort();
    expect(await ids()).toEqual([theirs.id, ...ours.slice(2)].sort());

    const session = await createSession();
    await waitForSandboxStart(owner, session.id);
    const sandboxId = session.sandboxId ?? '';
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => runner.close());
    await runner.connect();
    const attach = await runner.nextCommand('session.attach');
    await runner.emit(
      session.id,
      attach.nextSeq,
      Array.from({ length: 20 }, (_, i) => ({
        ...permissionRequest,
        payload: { ...permissionRequest.payload, requestId: `flood-${String(i)}` },
      })),
    );
    const { rows } = await sql<{ n: string }>`
      select count(*) as n from pgboss.job where name = 'notifications.push'
    `.execute(db);
    expect(Number(rows[0]?.n)).toBe(10);
    // The request the alert was raised for is answered within the push delay,
    // while the others still wait: the alert is still delivered.
    await runner.emit(session.id, attach.nextSeq + 20, [
      {
        type: 'permission.resolved',
        payload: {
          turnId: 'turn-test',
          requestId: 'flood-0',
          decision: 'allow',
          optionId: 'allow',
          source: 'user',
        },
      },
    ]);
    await waitFor(
      () => (send.mock.calls.length >= 10 ? true : undefined),
      'push to every kept subscription',
      20_000,
    );
    expect(send).toHaveBeenCalledTimes(10);
  });

  it('SEC-09: prunes subscriptions above the cap, by registration order, before pushing a notification', async () => {
    await start(randomBytes(32).toString('base64url'));
    const transport = server.app.get(PushTransport);
    vi.spyOn(transport, 'validate').mockResolvedValue(undefined);
    vi.spyOn(transport, 'send').mockResolvedValue(201);
    const session = await createSession();
    const { owner_id: ownerId } = await db
      .selectFrom('sessions')
      .select('owner_id')
      .where('id', '=', session.id)
      .executeTakeFirstOrThrow();
    // Registered before the cap, or under a larger one: 12, oldest first.
    const ids = Array.from({ length: 12 }, () => randomUUID());
    await db
      .insertInto('push_subscriptions')
      .values(
        ids.map((id, i) => ({
          id,
          user_id: ownerId,
          endpoint: `https://push.example.com/before-the-cap-${String(i)}`,
          p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
          revision: randomUUID(),
          created_at: new Date(Date.now() - (12 - i) * 60_000).toISOString(),
          last_success_at: null,
        })),
      )
      .execute();
    expect(await service.raise(prEvent(session.id))).not.toBeNull();
    const newest = ids.slice(2).sort();
    expect(
      (await db.selectFrom('push_subscriptions').select('id').execute())
        .map((row) => row.id)
        .sort(),
    ).toEqual(newest);
    const { rows } = await sql<{ subscription: string }>`
      select data->>'subscriptionId' as subscription from pgboss.job
      where name = 'notifications.push'
    `.execute(db);
    expect(rows.map((row) => row.subscription).sort()).toEqual(newest);
  });

  it('dedupes concurrent transactional raises, drops rolled-back jobs, retries independently, and removes 404/410 endpoints', async () => {
    await start(randomBytes(32).toString('base64url'));
    const transport = server.app.get(PushTransport);
    vi.spyOn(transport, 'validate').mockResolvedValue(undefined);
    const attempts = new Map<string, PushMessage[]>();
    const send = vi.spyOn(transport, 'send').mockImplementation((subscription, payload) => {
      expect(payload.length).toBeLessThanOrEqual(MAX_PUSH_PLAINTEXT_BYTES);
      const message = PushMessageSchema.parse(JSON.parse(payload.toString()));
      const calls = attempts.get(subscription.endpoint) ?? [];
      attempts.set(subscription.endpoint, [...calls, message]);
      if (subscription.endpoint.endsWith('/not-found')) return Promise.resolve(404);
      if (subscription.endpoint.endsWith('/gone')) return Promise.resolve(410);
      if (subscription.endpoint.endsWith('/retry') && calls.length === 0)
        return Promise.resolve(503);
      return Promise.resolve(201);
    });
    for (const suffix of ['success', 'retry', 'gone', 'not-found']) {
      await owner.json<PushSubscriptionInfo>(
        'POST',
        PUSH + '/subscriptions',
        browserSubscription(suffix),
      );
    }
    const session = await createSession();
    const trigger = prEvent(session.id);
    await expect(
      db.transaction().execute(async (tx) => {
        await service.raise(trigger, tx);
        throw new Error('rollback fixture');
      }),
    ).rejects.toThrow('rollback fixture');
    expect(await db.selectFrom('notifications').select('id').execute()).toEqual([]);
    expect(await db.selectFrom('notification_receipts').select('dedupe_key').execute()).toEqual([]);
    const rolledBack = await sql<{ exists: boolean }>`select exists(
      select 1 from pgboss.job where name = 'notifications.push'
    )`.execute(db);
    expect(rolledBack.rows[0]?.exists).toBe(false);

    const raised = await Promise.all(
      Array.from({ length: 4 }, () => db.transaction().execute((tx) => service.raise(trigger, tx))),
    );
    const [notification] = raised.filter((row): row is Notification => row !== null);
    expect(raised.filter(Boolean)).toHaveLength(1);
    if (notification === undefined) throw new Error('Missing transactional notification');

    const subscriptions = await waitFor(
      async () => {
        const rows = await db
          .selectFrom('push_subscriptions')
          .orderBy('endpoint')
          .selectAll()
          .execute();
        return rows.length === 2 && rows.every((row) => row.last_success_at !== null)
          ? rows
          : undefined;
      },
      'retry success and removal of expired endpoints',
      12000,
    );
    expect(subscriptions.map((row) => new URL(row.endpoint).pathname)).toEqual([
      '/retry',
      '/success',
    ]);
    expect(subscriptions.map((row) => row.failure_count)).toEqual([0, 0]);
    expect(send).toHaveBeenCalledTimes(5);
    expect(attempts.get(browserSubscription('retry').endpoint)).toHaveLength(2);
    expect(attempts.get(browserSubscription('success').endpoint)).toEqual([
      {
        notificationId: notification.id,
        type: 'pr_opened',
        title: 'PR #42 opened',
        body: 'A worker opened a pull request against main.',
        context: 'Worker session',
        sessionId: session.id,
        unreadCount: 1,
      },
    ]);
  }, 20000);
});
