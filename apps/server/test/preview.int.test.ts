import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import {
  PREVIEW_MAX_BODY_BYTES,
  PREVIEW_MAX_STREAMS,
  parseServerMessage,
  type PreviewGrant,
  type PreviewPorts,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { SESSION_COOKIE } from '../src/auth/auth.service.js';
import { hashToken } from '../src/common/crypto.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { PreviewRelay } from '../src/preview/preview-relay.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { StreamLimits } from '../src/streams/stream-limits.service.js';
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

const PORT = 5173;
const APP = 'https://app.example.com';
const provider = new StubSandboxProvider();
const cleanup: Array<() => Promise<void>> = [];
let a: RunningServer;
let b: RunningServer;
let api: ApiClient;
let databaseConnection: Db;
let databaseUrl: string;
let runner: FakeRunner;
let path: string;
let organizationId: string;
let projectId: string;

beforeAll(async () => {
  const database = await createTestDatabase();
  cleanup.push(database.drop);
  databaseUrl = database.url;
  const config = () =>
    testConfig(database.url, {
      ORCH_PUBLIC_ORIGIN: APP,
      ORCH_PREVIEW_HOST: 'preview.example.net',
      ORCH_MONITOR_INTERVAL_MS: '60000',
      ORCH_MAX_USER_STREAMS: '1',
    });
  a = await startTestServer(config(), provider);
  cleanup.push(() => a.close());
  b = await startTestServer(config(), provider);
  cleanup.push(() => b.close());
  databaseConnection = a.app.get<Db>(DATABASE);
  api = new ApiClient(b.url);
  await api.login();

  const project = await api.json<Project>('POST', '/api/projects', {
    name: 'Preview tests',
    repoUrl: 'https://github.com/example/preview.git',
    defaultBranch: 'main',
  });
  projectId = project.id;
  const row = await databaseConnection
    .selectFrom('projects')
    .select('organization_id')
    .where('id', '=', project.id)
    .executeTakeFirstOrThrow();
  organizationId = row.organization_id;
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Private preview',
    projectId: project.id,
  });
  path = `/api/sessions/${session.id}/preview`;
  await waitForSandboxStart(api, session.id);
  const sandboxId = session.sandboxId ?? '';
  runner = new FakeRunner(a.url, sandboxId, provider.tokenOf(sandboxId));
  cleanup.push(() => runner.close());
  await runner.connect([], ['preview', 'sandbox.sleep']);
  expect(runner.welcome?.preview).toBe(true);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  runner.send({ type: 'preview.ports', ports: [PORT] });
  await waitFor(
    async () =>
      (await api.json<PreviewPorts>('GET', `${path}/ports`)).ports.includes(PORT) || undefined,
    'runner snapshot on the second instance',
  );

  runner.socket?.on('message', (raw: Buffer) => {
    const message = parseServerMessage(raw.toString());
    if (message.type === 'preview.open') {
      const { streamId } = message;
      if (message.path === '/hold') return;
      if (message.upgrade) {
        const key = message.headers.find(([name]) => name === 'sec-websocket-key')?.[1] ?? '';
        const accept = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        runner.send({
          type: 'preview.headers',
          streamId,
          status: 101,
          headers: [['sec-websocket-accept', accept]],
        });
        runner.send({
          type: 'preview.data',
          streamId,
          data: Buffer.from([0x81, 2, 0x68, 0x69]).toString('base64'),
        });
      } else {
        runner.send({ type: 'preview.ready', streamId });
        runner.send({
          type: 'preview.headers',
          streamId,
          status: 200,
          headers: [
            ['content-type', 'text/plain'],
            ['set-cookie', 'fixture=discarded'],
            ['access-control-allow-origin', '*'],
          ],
        });
        runner.send({
          type: 'preview.data',
          streamId,
          data: Buffer.from('sandbox preview').toString('base64'),
        });
      }
    } else if (message.type === 'preview.ack') {
      const upgrade = runner.received.some(
        (candidate) =>
          candidate.type === 'preview.open' &&
          candidate.streamId === message.streamId &&
          candidate.upgrade,
      );
      if (!upgrade) runner.send({ type: 'preview.end', streamId: message.streamId });
    }
  });
});

afterAll(async () => {
  for (const close of cleanup.reverse()) await close();
});

async function issue(client = api, previewPath = path): Promise<URL> {
  const grant = await client.json<PreviewGrant>('POST', `${previewPath}/grants`, { port: PORT });
  return new URL(grant.url);
}

function previewRequest(
  server: RunningServer,
  address: URL,
  route: string,
  headers: Record<string, string> = {},
  method = 'GET',
  signal?: AbortSignal,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: '127.0.0.1',
        port: server.previewPort,
        path: route,
        method,
        signal,
        headers: { host: address.host, ...headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (data: Buffer) => chunks.push(data));
        response.on('error', reject);
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}

async function redeem(address: URL, server = a): Promise<string> {
  const exchange = await previewRequest(server, address, address.pathname + address.search);
  expect(exchange.status).toBe(303);
  expect(exchange.headers.location).toBe('/');
  const cookie = exchange.headers['set-cookie']?.[0] ?? '';
  expect(cookie).toMatch(
    /^__Host-orch_preview=.*; Path=\/; Max-Age=1200; HttpOnly; Secure; SameSite=None; Partitioned$/,
  );
  return cookie.split(';')[0] ?? '';
}

async function previewLogin(email: string) {
  const id = randomUUID();
  await databaseConnection
    .insertInto('users')
    .values({
      id,
      email,
      password_hash: null,
    })
    .execute();
  const token = randomUUID();
  await databaseConnection
    .insertInto('auth_sessions')
    .values({
      token_hash: hashToken(token),
      user_id: id,
      expires_at: new Date(Date.now() + 60_000),
    })
    .execute();
  return { id, headers: { cookie: `${SESSION_COOKIE}=${token}` } };
}

it('keeps grants private, short-lived, single-use and bound to the port, origin and active login', async () => {
  const anonymous = new ApiClient(b.url);
  expect((await anonymous.request('GET', `${path}/ports`)).status).toBe(401);
  expect((await anonymous.request('POST', `${path}/grants`, { port: PORT })).status).toBe(401);
  expect((await api.request('POST', `${path}/grants`, { port: 9222 })).status).toBe(404);

  const other = new ApiClient(b.url);
  const { id, headers: otherHeaders } = await previewLogin('public-preview@example.com');
  const memberPorts = await other.request('GET', `${path}/ports`, undefined, otherHeaders);
  expect(memberPorts.status).toBe(200);
  expect(await memberPorts.json()).toEqual({ ports: [PORT] });

  await databaseConnection
    .updateTable('organization_members')
    .set({ role: 'viewer' })
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', id)
    .execute();
  expect((await other.request('GET', `${path}/ports`, undefined, otherHeaders)).status).toBe(200);
  expect((await other.request('POST', `${path}/grants`, { port: PORT }, otherHeaders)).status).toBe(
    403,
  );

  await databaseConnection
    .updateTable('organization_members')
    .set({ role: 'member' })
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', id)
    .execute();
  const uninvited = await other.request('POST', `${path}/grants`, { port: PORT }, otherHeaders);
  expect(uninvited.status).toBe(403);
  expect(await uninvited.json()).toMatchObject({ code: 'session_write_forbidden' });
  const collaborators = path.replace(/preview$/, 'collaborators');
  expect((await api.request('POST', collaborators, { userId: id })).status).toBe(204);

  const memberGrant = await other.request('POST', `${path}/grants`, { port: PORT }, otherHeaders);
  expect(memberGrant.status).toBe(201);
  const memberAddress = new URL(((await memberGrant.json()) as PreviewGrant).url);
  const pendingGrant = await other.request('POST', `${path}/grants`, { port: PORT }, otherHeaders);
  expect(pendingGrant.status).toBe(201);
  const pendingAddress = new URL(((await pendingGrant.json()) as PreviewGrant).url);
  const memberCookie = await redeem(memberAddress);
  expect((await previewRequest(b, memberAddress, '/', { cookie: memberCookie })).status).toBe(200);

  await databaseConnection
    .updateTable('organization_members')
    .set({ role: 'viewer' })
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', id)
    .execute();
  expect((await previewRequest(b, memberAddress, '/', { cookie: memberCookie })).status).toBe(200);
  expect((await api.request('DELETE', `${collaborators}/${id}`)).status).toBe(204);
  expect(
    (await previewRequest(a, pendingAddress, pendingAddress.pathname + pendingAddress.search))
      .status,
  ).toBe(401);
  expect((await previewRequest(b, memberAddress, '/', { cookie: memberCookie })).status).toBe(401);
  expect(
    (await previewRequest(b, memberAddress, '/downgraded', { cookie: memberCookie }, 'POST'))
      .status,
  ).toBe(401);
  expect(
    runner.received.some(
      (message) => message.type === 'preview.open' && message.path === '/downgraded',
    ),
  ).toBe(false);

  const client = new ApiClient(b.url);
  await client.login();
  const address = await issue(client);
  const grantPath = address.pathname + address.search;
  const wrongPort = new URL(address);
  wrongPort.hostname = address.hostname.replace('p5173-', 'p5174-');
  expect((await previewRequest(a, wrongPort, grantPath)).status).toBe(401);
  const tampered = `${grantPath.slice(0, -2)}${grantPath.at(-2) === 'A' ? 'B' : 'A'}${grantPath.at(-1)}`;
  expect((await previewRequest(a, address, tampered)).status).toBe(401);
  expect((await previewRequest(b, address, '/', { cookie: client.cookieHeader })).status).toBe(401);
  const cookie = await redeem(address);
  expect((await previewRequest(b, address, grantPath)).status).toBe(401);
  expect((await previewRequest(b, wrongPort, '/', { cookie })).status).toBe(401);
  expect(
    (await previewRequest(b, address, '/', { cookie, origin: 'https://attacker.example' })).status,
  ).toBe(403);
  expect(
    (await previewRequest(b, address, '/sw.js', { cookie, 'service-worker': 'script' })).status,
  ).toBe(403);

  const forwarded = await previewRequest(b, address, '/hello', {
    cookie: `${cookie}; ${client.cookieHeader}`,
  });
  expect(forwarded).toMatchObject({ status: 200, body: 'sandbox preview' });
  expect(forwarded.headers['set-cookie']).toBeUndefined();
  expect(forwarded.headers['access-control-allow-origin']).toBeUndefined();
  expect(forwarded.headers['content-security-policy']).toContain(`frame-ancestors ${APP}`);
  const message = runner.received.find(
    (candidate) => candidate.type === 'preview.open' && candidate.path === '/hello',
  );
  expect(message).toMatchObject({ port: PORT });
  if (message?.type !== 'preview.open') throw new Error('Missing forwarded request');
  expect(message.headers.some(([name]) => name === 'cookie')).toBe(false);

  expect((await previewRequest(b, address, '/mutation', { cookie }, 'POST')).status).toBe(200);
  const previewActions = [
    'preview.grant_issue',
    'preview.grant_redeem',
    'preview.request',
  ] as const;
  await waitFor(async () => {
    const events = await databaseConnection
      .selectFrom('audit_events')
      .select('action')
      .where('organization_id', '=', organizationId)
      .where('outcome', '=', 'success')
      .where('action', 'in', previewActions)
      .execute();
    const actions = new Set(events.map(({ action }) => action));
    return previewActions.every((action) => actions.has(action)) || undefined;
  }, 'organization-scoped preview audit entries');

  await client.request('POST', '/api/auth/logout', {});
  expect((await previewRequest(b, address, '/', { cookie })).status).toBe(401);

  const expired = await issue();
  await databaseConnection
    .updateTable('preview_grants')
    .set({ expires_at: new Date(0) })
    .where('cookie_hash', 'is', null)
    .execute();
  expect((await previewRequest(a, expired, expired.pathname + expired.search)).status).toBe(401);
});

it('requires private project access and a session invitation to issue, redeem and use a grant', async () => {
  const { id, headers } = await previewLogin('private-preview@example.com');
  const member = new ApiClient(b.url);
  const projectAccess = `/api/projects/${projectId}/access`;
  const collaborators = path.replace(/preview$/, 'collaborators');
  await api.json('PATCH', projectAccess, { visibility: 'private' });
  try {
    expect((await member.request('GET', `${path}/ports`)).status).toBe(401);
    expect((await member.request('POST', `${path}/grants`, { port: PORT })).status).toBe(401);
    const ports = () => member.request('GET', `${path}/ports`, undefined, headers);
    const grant = () => member.request('POST', `${path}/grants`, { port: PORT }, headers);
    expect((await ports()).status).toBe(404);
    expect((await grant()).status).toBe(404);

    await api.json('PATCH', projectAccess, { memberIds: [id] });
    expect(await (await ports()).json()).toEqual({ ports: [PORT] });
    const uninvited = await grant();
    expect(uninvited.status).toBe(403);
    expect(await uninvited.json()).toMatchObject({ code: 'session_write_forbidden' });
    expect((await api.request('POST', collaborators, { userId: id })).status).toBe(204);
    const issued = await grant();
    expect(issued.status).toBe(201);
    const address = new URL(((await issued.json()) as PreviewGrant).url);
    const cookie = await redeem(address);
    expect((await previewRequest(b, address, '/', { cookie })).status).toBe(200);
    const unused = await grant();
    expect(unused.status).toBe(201);
    const pending = new URL(((await unused.json()) as PreviewGrant).url);

    await api.json('PATCH', projectAccess, { memberIds: [] });
    expect((await ports()).status).toBe(404);
    expect((await grant()).status).toBe(404);
    expect((await previewRequest(a, pending, pending.pathname + pending.search)).status).toBe(401);
    expect((await previewRequest(b, address, '/', { cookie })).status).toBe(401);
    expect((await previewRequest(b, address, '/')).status).toBe(401);
  } finally {
    expect((await api.request('DELETE', `${collaborators}/${id}`)).status).toBe(204);
    await api.json('PATCH', projectAccess, { visibility: 'public', memberIds: [] });
  }
});

it('streams previews while the runner control queue is waiting for Postgres', async () => {
  const address = await issue();
  const cookie = await redeem(address);
  const sandboxes = a.app.get(SandboxesService);
  const checkGrant = sandboxes.runnerGrantRefusal.bind(sandboxes);
  let release: () => void = () => undefined;
  const controlCheck = new Promise<void>((resolve) => {
    release = resolve;
  });
  const check = vi.spyOn(sandboxes, 'runnerGrantRefusal').mockImplementation(async (grant) => {
    await controlCheck;
    return checkGrant(grant);
  });
  try {
    runner.send({ type: 'command.receipts', commandIds: [randomUUID()] });
    await vi.waitFor(() => {
      expect(check).toHaveBeenCalled();
    });
    const response = await previewRequest(
      b,
      address,
      '/while-control-waits',
      { cookie },
      'GET',
      AbortSignal.timeout(3_000),
    );
    expect(response).toMatchObject({ status: 200, body: 'sandbox preview' });
  } finally {
    check.mockRestore();
    release();
  }
});

it('serves a burst of plain preview requests without creating stream leases', async () => {
  const address = await issue();
  const cookie = await redeem(address);
  const admit = [a, b].map(({ app }) => vi.spyOn(app.get(StreamLimits), 'admit'));
  const load = (index: number) =>
    previewRequest(index % 2 === 0 ? a : b, address, `/modules/${index}.js`, { cookie });

  try {
    for (let index = 0; index < 150; index++) {
      expect(await load(index)).toMatchObject({ status: 200, body: 'sandbox preview' });
    }
    const burst = await Promise.all(Array.from({ length: 30 }, (_, index) => load(150 + index)));
    for (const response of burst) {
      expect(response).toMatchObject({ status: 200, body: 'sandbox preview' });
    }
    for (const admission of admit) expect(admission).not.toHaveBeenCalled();
    expect(await databaseConnection.selectFrom('stream_leases').select('id').execute()).toEqual([]);
  } finally {
    for (const admission of admit) admission.mockRestore();
  }
});

it('routes parallel previews on the same port to their own sessions', async () => {
  const local = await startTestServer(
    testConfig(databaseUrl, { ORCH_MONITOR_INTERVAL_MS: '60000' }),
    provider,
  );
  cleanup.push(() => local.close());
  const client = new ApiClient(local.url);
  await client.login();
  const previews = [];
  for (const body of ['first session', 'second session']) {
    const session = await client.json<SessionDetail>('POST', '/api/sessions', {
      name: body,
      projectId,
    });
    const previewPath = `/api/sessions/${session.id}/preview`;
    await waitForSandboxStart(client, session.id);
    const sandboxId = session.sandboxId ?? '';
    const target = new FakeRunner(local.url, sandboxId, provider.tokenOf(sandboxId));
    cleanup.push(() => target.close());
    await target.connect([], ['preview']);
    await target.nextCommand('session.attach');
    await target.emit(session.id, 2, [
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      },
    ]);
    target.send({ type: 'preview.ports', ports: [PORT] });
    await waitFor(
      async () =>
        (await client.json<PreviewPorts>('GET', `${previewPath}/ports`)).ports.includes(PORT) ||
        undefined,
      `preview port for ${body}`,
    );
    const address = await issue(client, previewPath);
    expect(address.hostname).toBe(`p${PORT}-${session.id}.localhost`);
    const cookie = await redeem(address, local);
    previews.push({ target, address, cookie, body });
  }

  const signal = AbortSignal.timeout(10_000);
  const responses = Promise.all(
    previews.map(({ address, cookie }) =>
      previewRequest(local, address, '/', { cookie }, 'GET', signal),
    ),
  );
  // Wait for both runners to receive their requests before either can reply.
  const opens = Promise.all(
    previews.map(async ({ target, body }) => {
      const open = await waitFor(
        () => target.received.find((message) => message.type === 'preview.open'),
        `preview request for ${body}`,
        5_000,
      );
      return { target, body, streamId: open.streamId };
    }),
  );
  const replies = opens.then((requests) =>
    Promise.all(
      requests.map(async ({ target, body, streamId }) => {
        target.send({ type: 'preview.ready', streamId });
        target.send({ type: 'preview.headers', streamId, status: 200, headers: [] });
        target.send({ type: 'preview.data', streamId, data: Buffer.from(body).toString('base64') });
        await waitFor(
          () => target.received.find((m) => m.type === 'preview.ack' && m.streamId === streamId),
          `preview acknowledgement for ${body}`,
        );
        target.send({ type: 'preview.end', streamId });
      }),
    ),
  );
  const [results] = await Promise.all([responses, replies]);
  expect(results.map(({ status, body }) => ({ status, body }))).toEqual(
    previews.map(({ body }) => ({ status: 200, body })),
  );
});

it('limits streams and body sizes on the owning server and carries upgrades across replicas', async () => {
  const address = await issue();
  const cookie = await redeem(address);
  expect(
    (
      await previewRequest(
        b,
        address,
        '/large',
        {
          cookie,
          'content-length': String(PREVIEW_MAX_BODY_BYTES + 1),
        },
        'POST',
      )
    ).status,
  ).toBe(413);
  expect(
    runner.received.some((message) => message.type === 'preview.open' && message.path === '/large'),
  ).toBe(false);

  const open = vi.spyOn(a.app.get(PreviewRelay), 'open');
  const controllers = Array.from({ length: PREVIEW_MAX_STREAMS }, () => new AbortController());
  const pending = controllers.map((controller) =>
    previewRequest(b, address, '/hold', { cookie }, 'GET', controller.signal).catch(
      () => undefined,
    ),
  );
  const queued = new AbortController();
  const waiting: Promise<unknown>[] = [];
  const delivered = (path: string) =>
    open.mock.calls.some(([, , , client]) => client.request.url === path) || undefined;
  try {
    await waitFor(
      () =>
        runner.received.filter(
          (message) => message.type === 'preview.open' && message.path === '/hold',
        ).length === PREVIEW_MAX_STREAMS || undefined,
      'all preview slots opened',
    );
    const discard = new AbortController();
    const discarded = previewRequest(
      a,
      address,
      '/queued-disconnect',
      { cookie },
      'GET',
      discard.signal,
    ).catch(() => undefined);
    waiting.push(discarded);
    await waitFor(() => delivered('/queued-disconnect'), 'disconnected client queued');
    discard.abort();
    await discarded;

    const revoked = new ApiClient(b.url);
    await revoked.login();
    const revokedAddress = await issue(revoked);
    const revokedCookie = await redeem(revokedAddress);
    const revokedRequest = previewRequest(
      a,
      revokedAddress,
      '/queued-revoked',
      { cookie: revokedCookie },
      'GET',
      queued.signal,
    ).catch(() => undefined);
    waiting.push(revokedRequest);
    await waitFor(() => delivered('/queued-revoked'), 'revoked client queued');
    await revoked.request('POST', '/api/auth/logout', {});

    const first = previewRequest(
      b,
      address,
      '/queued-first',
      { cookie },
      'GET',
      queued.signal,
    ).catch(() => undefined);
    waiting.push(first);
    await waitFor(() => delivered('/queued-first'), 'first client queued');
    const second = previewRequest(
      a,
      address,
      '/queued-second',
      { cookie },
      'GET',
      queued.signal,
    ).catch(() => undefined);
    waiting.push(second);
    await waitFor(() => delivered('/queued-second'), 'second client queued');
    expect(
      runner.received.some(
        (message) => message.type === 'preview.open' && message.path.startsWith('/queued-'),
      ),
    ).toBe(false);

    controllers[0]?.abort();
    expect((await revokedRequest)?.status).toBe(401);
    expect((await first)?.status).toBe(200);
    expect((await second)?.status).toBe(200);
    const reopened = runner.received.flatMap((message) =>
      message.type === 'preview.open' && message.path.startsWith('/queued-') ? [message.path] : [],
    );
    expect(reopened).toEqual(['/queued-first', '/queued-second']);
  } finally {
    open.mockRestore();
    queued.abort();
    for (const controller of controllers) controller.abort();
    await Promise.all([...pending, ...waiting]);
  }
  await waitFor(
    () =>
      runner.received.filter(
        (message) => message.type === 'preview.abort' && message.reason === 'closed',
      ).length >= PREVIEW_MAX_STREAMS || undefined,
    'cancelled streams released',
  );

  const ws = new WebSocket(`ws://127.0.0.1:${b.previewPort}/hmr`, {
    headers: { host: address.host, origin: address.origin, cookie },
  });
  try {
    const first = await new Promise<WebSocket.RawData>((resolve, reject) => {
      ws.once('message', (message) => {
        resolve(message);
      });
      ws.once('error', reject);
    });
    expect(first).toEqual(Buffer.from('hi'));
    expect(
      await databaseConnection.selectFrom('stream_leases').select('id').execute(),
    ).toHaveLength(1);
  } finally {
    ws.terminate();
  }

  runner.send({ type: 'preview.ports', ports: [] });
  await waitFor(
    async () =>
      (await api.json<PreviewPorts>('GET', `${path}/ports`)).ports.length === 0 || undefined,
    'closed port removed',
  );
  expect((await previewRequest(b, address, '/', { cookie })).status).toBe(401);
});

it('keeps an idle sandbox awake for authorized previews and throttles updates across replicas', async () => {
  runner.send({ type: 'preview.ports', ports: [PORT] });
  await waitFor(
    async () =>
      (await api.json<PreviewPorts>('GET', `${path}/ports`)).ports.includes(PORT) || undefined,
    'preview port available again',
  );
  const address = await issue();
  const cookie = await redeem(address, b);
  await api.json<Project>('PATCH', `/api/projects/${projectId}`, {
    settings: { sandboxIdleStopMinutes: 1 },
  });

  const sandboxId = runner.sandboxId;
  const past = sql<Date>`statement_timestamp() - interval '2 minutes'`;
  const state = () =>
    databaseConnection
      .selectFrom('sandboxes')
      .select(['status', sql<string>`idle_activity_at::text`.as('activity')])
      .where('id', '=', sandboxId)
      .executeTakeFirstOrThrow();
  await databaseConnection
    .updateTable('sessions')
    .set({ updated_at: past })
    .where('sandbox_id', '=', sandboxId)
    .execute();
  await databaseConnection
    .updateTable('runner_commands')
    .set({ created_at: past })
    .where('sandbox_id', '=', sandboxId)
    .execute();
  await databaseConnection
    .updateTable('sandboxes')
    .set({ idle_activity_at: past, idle_stream_until: past })
    .where('id', '=', sandboxId)
    .execute();
  const before = await state();

  expect((await previewRequest(b, address, '/idle')).status).toBe(401);
  expect(await state()).toEqual(before);
  expect((await previewRequest(b, address, '/idle', { cookie })).status).toBe(200);
  const active = await state();
  expect(active.activity).not.toBe(before.activity);
  expect((await previewRequest(a, address, '/idle', { cookie })).status).toBe(200);
  expect(await state()).toEqual(active);

  const monitor = b.app.get(SandboxesService);
  await monitor.monitorTick();
  expect((await state()).status).toBe('running');

  await databaseConnection
    .updateTable('sandboxes')
    .set({ idle_activity_at: past, idle_stream_until: past })
    .where('id', '=', sandboxId)
    .execute();
  await monitor.monitorTick();
  expect((await state()).status).toBe('idle_stopping');
  await runner.nextCommand('sandbox.sleep');
});
