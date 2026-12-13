import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  type CreatedPersonalToken,
  type CreatedInvitation,
  type Me,
  type OrganizationSummary,
  type PersonalToken,
  type PersonalTokenScope,
  type ProjectWebhook,
  RUNNER_WS_PATH,
  WEBHOOK_EVENTS,
  type WebhookAttempt,
  WebhookPayloadSchema,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { WebhookDispatcher } from '../src/webhooks/webhook-dispatcher.js';
import { WebhookTransport } from '../src/webhooks/webhook-transport.js';
import { RUNNER_EPOCH_HEADERS, ApiClient } from './harness.js';
import {
  createProject,
  createSession,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const TOKENS = '/api/auth/tokens';
let test: SettingsTestServer;
let dispatcher: WebhookDispatcher;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64') });
  cleanups.push(() => stopSettingsServer(test));
  dispatcher = test.server.app.get(WebhookDispatcher);
  await dispatcher.stop();
});

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

function mint(scopes: PersonalTokenScope[], api = test.api): Promise<CreatedPersonalToken> {
  return api.json('POST', TOKENS, {
    name: 'API test',
    scopes,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

function unauthenticated() {
  return new ApiClient(test.server.url);
}

function runnerUpgrade(token: string): Promise<number | undefined> {
  const socket = new WebSocket(`${test.server.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
    headers: { ...RUNNER_EPOCH_HEADERS, ...bearer(token) },
  });
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('open', () => {
      socket.close();
      resolve(101);
    });
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
}

it('stores hashes, checks scopes and ownership, and keeps token management and runner auth separate', async () => {
  const client = unauthenticated();
  const project = await createProject(test.api);
  const ownSession = await createSession(test.api, { projectId: project.id });
  const path = `/api/sessions/${ownSession.id}`;
  const created = await mint(['project.read', 'session.read']);
  expect(created.lastUsedAt).toBeNull();
  const hash = createHash('sha256').update(created.token).digest('hex');
  const stored = await test.db
    .selectFrom('personal_access_tokens')
    .selectAll()
    .where('id', '=', created.id)
    .executeTakeFirstOrThrow();
  expect(stored.token_hash === hash).toBe(true);
  expect(JSON.stringify(stored).includes(created.token)).toBe(false);

  const headers = bearer(created.token);
  const read = await client.request('GET', `/api/projects/${project.id}`, undefined, headers);
  expect(read.status).toBe(200);
  expect(read.headers.get('cache-control')).toBe('no-store');
  expect((await client.request('GET', path, undefined, headers)).status).toBe(200);
  expect((await client.request('HEAD', path, undefined, headers)).status).toBe(200);
  expect((await test.api.request('PATCH', path, { title: 'renamed' }, headers)).status).toBe(403);
  expect((await client.request('GET', TOKENS, undefined, headers)).status).toBe(401);
  expect((await test.api.request('POST', TOKENS, {}, headers)).status).toBe(401);
  expect((await test.other.request('DELETE', `${TOKENS}/${created.id}`)).status).toBe(404);

  const other = await mint(['session.read'], test.other);
  expect((await client.request('GET', path, undefined, bearer(other.token))).status).toBe(404);
  expect(
    (
      await client.request(
        'POST',
        `/api/runner/sessions/${ownSession.id}/environment`,
        { requestId: randomUUID() },
        headers,
      )
    ).status,
  ).toBe(401);
  expect(await runnerUpgrade(created.token)).toBe(401);

  const list = await test.api.json<PersonalToken[]>('GET', TOKENS);
  expect(list.find(({ id }) => id === created.id)?.lastUsedAt).toEqual(expect.any(String));
  expect(JSON.stringify(list).includes(created.token)).toBe(false);

  const stream = await fetch(`${test.server.url}${path}/stream`, {
    headers,
    signal: AbortSignal.timeout(6000),
  });
  expect(stream.status).toBe(200);
  expect((await test.api.request('DELETE', `${TOKENS}/${created.id}`)).status).toBe(204);
  await stream.text(); // Finishes after the auth recheck, before the timeout.
  expect((await client.request('GET', path, undefined, headers)).status).toBe(401);
});

it('refuses expired tokens and charges a shared quota for admitted Bearer credentials', async () => {
  const client = unauthenticated();
  const invalid = await test.api.request('POST', TOKENS, {
    name: 'expired',
    scopes: ['account.read'],
    expiresAt: new Date(0).toISOString(),
  });
  expect(invalid.status).toBe(400);
  const created = await mint(['account.read']);
  const bucket = createHash('sha256').update(`pat:token:${created.id}`).digest('hex');
  await test.db
    .insertInto('login_attempts')
    .values({
      bucket,
      attempts: 119,
      expires_at: sql<Date>`now() + interval '1 minute'`,
    })
    .execute();
  const call = () => client.request('GET', '/api/auth/me', undefined, bearer(created.token));
  const results = await Promise.all([call(), call()]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 429]);
  expect(results.find(({ status }) => status === 429)?.headers.get('retry-after')).toBe('60');
  await test.db
    .updateTable('personal_access_tokens')
    .set({ expires_at: sql<Date>`now() - interval '1 second'` })
    .where('id', '=', created.id)
    .execute();
  expect((await call()).status).toBe(401);
});

it('does not lend an instance administrator’s instance powers to a personal token', async () => {
  const token = await mint(['source_control.read']);
  const path = '/api/source-control/connections';
  expect((await test.api.request('GET', path)).status).toBe(200);
  expect(
    (await unauthenticated().request('GET', path, undefined, bearer(token.token))).status,
  ).toBe(403);
});

it('calculates the longest supported expiry from the server clock', async () => {
  const request = { name: 'Annual status token', scopes: ['account.read'] };
  const maxExpiryMs = 365 * 86_400_000;
  const before = Date.now();
  const created = await test.api.json<CreatedPersonalToken>('POST', TOKENS, {
    ...request,
    expiresInDays: 365,
  });
  const expiresAt = Date.parse(created.expiresAt);
  expect(expiresAt).toBeGreaterThanOrEqual(before + maxExpiryMs);
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + maxExpiryMs);

  for (const expiry of [
    { expiresInDays: 366 },
    { expiresInDays: 0 },
    {},
    {
      expiresInDays: 365,
      expiresAt: created.expiresAt,
    },
  ]) {
    expect((await test.api.request('POST', TOKENS, { ...request, ...expiry })).status).toBe(400);
  }
});

it('queues selected project events once with the producer transaction', async () => {
  const project = await createProject(test.api);
  const path = `/api/projects/${project.id}/webhooks`;
  const secret = randomBytes(32).toString('base64url');
  const config = { url: 'https://receiver.example.test/events', secret, events: WEBHOOK_EVENTS };
  const hook = await test.api.json<ProjectWebhook>('POST', path, config);
  await test.api.json<ProjectWebhook>('POST', path, { ...config, events: ['ci.passed'] });
  const reader = await mint(['project.webhooks.read']);
  expect(
    (await unauthenticated().request('GET', path, undefined, bearer(reader.token))).status,
  ).toBe(200);
  expect((await unauthenticated().request('POST', path, config, bearer(reader.token))).status).toBe(
    403,
  );
  const session = await createSession(test.api, { projectId: project.id });
  const separate = await test.api.json<OrganizationSummary>('POST', '/api/organizations', {
    name: 'Webhook isolation fixture',
  });
  const other = await test.other.json<Me>('GET', '/api/auth/me');
  const invitation = await test.api.json<CreatedInvitation>(
    'POST',
    `/api/organizations/${separate.id}/invitations`,
    {
      email: other.email,
      role: 'owner',
    },
  );
  await test.other.json('POST', '/api/invitations/accept', { token: invitation.token });
  const otherProject = await createProject(test.other);
  await createSession(test.other, { projectId: otherProject.id });
  expect((await test.other.request('GET', path)).status).toBe(404);
  expect(
    (
      await test.other.request('POST', `/api/projects/${otherProject.id}/webhooks`, {
        ...config,
        url: 'http://127.0.0.1/',
        allowPrivate: true,
      })
    ).status,
  ).toBe(403);
  expect(
    (await test.api.request('POST', path, { ...config, url: 'http://[::ffff:7f00:1]/' })).status,
  ).toBe(400);

  const requestId = randomUUID();
  await test.db.transaction().execute(async (tx) => {
    await tx
      .insertInto('session_events')
      .values({
        session_id: session.id,
        seq: 100,
        type: 'permission.requested',
        payload: JSON.stringify({ requestId, title: 'Private permission details' }),
        created_at: new Date(),
      })
      .execute();
    expect(
      await tx
        .selectFrom('webhook_deliveries')
        .select('event')
        .where('webhook_id', '=', hook.id)
        .where('event', '=', 'permission.requested')
        .execute(),
    ).toHaveLength(1);
    expect(
      await test.db
        .selectFrom('webhook_deliveries')
        .select('event')
        .where('webhook_id', '=', hook.id)
        .where('event', '=', 'permission.requested')
        .execute(),
    ).toHaveLength(0);
  });
  await test.db
    .insertInto('session_events')
    .values({
      session_id: session.id,
      seq: 100,
      type: 'permission.requested',
      payload: JSON.stringify({ requestId }),
      created_at: new Date(),
    })
    .onConflict((conflict) => conflict.columns(['session_id', 'seq']).doNothing())
    .execute();

  await sql`insert into pull_requests(session_id, host, number, state, checks_state, head_sha)
    values (${session.id}, 'github', 10, 'open', 'failing', 'abcdef')
    on conflict (session_id) do update set number = 10, state = 'open',
      checks_state = 'failing', head_sha = 'abcdef'`.execute(test.db);
  await test.db
    .updateTable('pull_requests')
    .set({ checks_state: 'failing' })
    .where('session_id', '=', session.id)
    .execute();
  await test.db
    .updateTable('pull_requests')
    .set({ state: 'merged', checks_state: 'passing' })
    .where('session_id', '=', session.id)
    .execute();
  await test.db
    .insertInto('session_events')
    .values([
      {
        session_id: session.id,
        seq: 101,
        type: 'session.failed',
        payload: '{}',
        created_at: new Date(),
      },
      {
        session_id: session.id,
        seq: 102,
        type: 'session.stopped',
        payload: '{}',
        created_at: new Date(),
      },
    ])
    .execute();
  const pending = await test.db
    .selectFrom('webhook_deliveries')
    .select(['event', 'data'])
    .where('webhook_id', '=', hook.id)
    .execute();
  expect(pending.map(({ event }) => event).sort()).toEqual([...WEBHOOK_EVENTS].sort());
  expect(pending.find(({ event }) => event === 'permission.requested')?.data).toEqual({
    sessionId: session.id,
    requestId,
  });
  expect(pending.find(({ event }) => event === 'pull_request.merged')?.data).toEqual({
    sessionId: session.id,
    pullRequestNumber: 10,
    headSha: 'abcdef',
  });

  const otherHooks = await test.db
    .selectFrom('project_webhooks')
    .select('id')
    .where('project_id', '=', project.id)
    .where('id', '!=', hook.id)
    .executeTakeFirstOrThrow();
  const selected = await test.db
    .selectFrom('webhook_deliveries')
    .select('event')
    .where('webhook_id', '=', otherHooks.id)
    .execute();
  expect(selected).toEqual([{ event: 'ci.passed' }]);
  await test.api.request('DELETE', `${path}/${hook.id}`);
  await test.api.request('DELETE', `${path}/${otherHooks.id}`);
});

it('signs and retries a test delivery with a stable id, with only safe diagnostics in the attempt log', async () => {
  const project = await createProject(test.api);
  const path = `/api/projects/${project.id}/webhooks`;
  const secret = randomBytes(32).toString('base64url');
  const privatePath = randomUUID();
  const url = `http://127.0.0.1/${privatePath}`;
  const hook = await test.api.json<ProjectWebhook>('POST', path, {
    url,
    secret,
    events: ['ci.passed'],
    allowPrivate: true,
  });
  const hookPath = `${path}/${hook.id}`;
  const stored = await test.db
    .selectFrom('project_webhooks')
    .selectAll()
    .where('id', '=', hook.id)
    .executeTakeFirstOrThrow();
  const listing = await test.api.json('GET', path);
  for (const data of [hook, stored, listing]) {
    expect(JSON.stringify(data).includes(secret)).toBe(false);
    expect(JSON.stringify(data).includes(privatePath)).toBe(false);
  }
  expect(hook.origin).toBe('http://127.0.0.1');
  const { deliveryId } = await test.api.json<{ deliveryId: string }>('POST', `${hookPath}/test`);
  expect((await test.api.request('POST', `${hookPath}/test`)).status).toBe(429);

  const transport = vi
    .spyOn(test.server.app.get(WebhookTransport), 'send')
    .mockResolvedValueOnce({ statusCode: 503, failure: 'http_status' })
    .mockResolvedValueOnce({ statusCode: 204, failure: null });
  try {
    await Promise.all([dispatcher.tick(), dispatcher.tick()]);
    expect(transport).toHaveBeenCalledTimes(1);
    const first = await test.api.json<WebhookAttempt[]>('GET', `${hookPath}/deliveries`);
    expect(first).toMatchObject([
      {
        deliveryId,
        attempt: 1,
        statusCode: 503,
        failure: 'http_status',
      },
    ]);
    expect(typeof first[0]?.nextAttemptAt).toBe('string');
    await test.db
      .updateTable('webhook_deliveries')
      .set({ next_attempt_at: new Date(0) })
      .where('id', '=', deliveryId)
      .execute();
    await dispatcher.tick();
    expect(transport).toHaveBeenCalledTimes(2);
    for (const [destination, allowPrivate, body, headers] of transport.mock.calls) {
      expect(destination === url).toBe(true);
      expect(allowPrivate).toBe(true);
      const timestamp = headers['X-Orch-Webhook-Timestamp'];
      const expected = createHmac('sha256', secret)
        .update(`${timestamp}.`)
        .update(body)
        .digest('hex');
      expect(headers['X-Orch-Webhook-Signature'] === `sha256=${expected}`).toBe(true);
      expect(headers['X-Orch-Webhook-Delivery']).toBe(deliveryId);
      expect(WebhookPayloadSchema.parse(JSON.parse(body))).toMatchObject({
        id: deliveryId,
        projectId: project.id,
        event: 'webhook.test',
      });
    }
    const log = await test.api.json<WebhookAttempt[]>('GET', `${hookPath}/deliveries`);
    expect(log).toMatchObject([
      { deliveryId, attempt: 2, statusCode: 204, failure: null, nextAttemptAt: null },
      { deliveryId, attempt: 1, statusCode: 503, failure: 'http_status' },
    ]);
    const updated = await test.api.json<ProjectWebhook>('PATCH', hookPath, { allowPrivate: false });
    expect(updated).toMatchObject({ origin: hook.origin, allowPrivate: false });
    expect(JSON.stringify(log).includes(secret)).toBe(false);
    expect(JSON.stringify(log).includes(privatePath)).toBe(false);
  } finally {
    transport.mockRestore();
    await test.api.request('DELETE', hookPath);
  }
});

it('reclaims a delivery after an interrupted worker and fences the old attempt', async () => {
  const project = await createProject(test.api);
  const path = `/api/projects/${project.id}/webhooks`;
  const hook = await test.api.json<ProjectWebhook>('POST', path, {
    url: 'https://receiver.example.test/events',
    secret: randomBytes(32).toString('base64url'),
    events: ['ci.failed'],
  });
  const hookPath = `${path}/${hook.id}`;
  const { deliveryId } = await test.api.json<{ deliveryId: string }>('POST', `${hookPath}/test`);
  // The fake first worker takes a claim, then the lease elapses before it receives a response.
  let response: (() => void) | undefined;
  const transport = vi
    .spyOn(test.server.app.get(WebhookTransport), 'send')
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          response = () => {
            resolve({ statusCode: 200, failure: null });
          };
        }),
    )
    .mockResolvedValueOnce({ statusCode: 204, failure: null });
  const first = dispatcher.tick();
  try {
    await vi.waitFor(() => {
      expect(response).toBeDefined();
    });
    await test.db
      .updateTable('webhook_deliveries')
      .set({ next_attempt_at: new Date(0) })
      .where('id', '=', deliveryId)
      .execute();
    await dispatcher.tick();
    response?.();
    await first;
    const log = await test.api.json<WebhookAttempt[]>('GET', `${hookPath}/deliveries`);
    expect(log).toMatchObject([
      { attempt: 2, statusCode: 204, failure: null },
      { attempt: 1, statusCode: null, failure: 'interrupted' },
    ]);
  } finally {
    response?.();
    await first;
    transport.mockRestore();
    await test.api.request('DELETE', hookPath);
  }
});
