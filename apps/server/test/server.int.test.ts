import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CommandAccepted,
  DIAGRAM_FRAME_PATH,
  DIAGRAM_FRAME_SCRIPT_PATH,
  type EventBody,
  foldSessionActivity,
  MAX_FRAME_BYTES,
  type Me,
  planEventFrames,
  type SessionDetail,
  type SessionEvent,
  type SessionSummary,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AppConfig } from '../src/config/config.js';
import { EventLogService } from '../src/events/event-log.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  RUNNER_EPOCH_HEADERS,
  SseReader,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

let database: { url: string; drop: () => Promise<void> };
let config: AppConfig;
let provider: StubSandboxProvider;
let server: RunningServer;
let api: ApiClient;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  const webDist = await mkdtemp(join(tmpdir(), 'orch-web-'));
  await writeFile(join(webDist, 'index.html'), '<!doctype html><title>Test app</title>');
  await writeFile(join(webDist, 'push-worker.js'), 'export {};');
  await writeFile(join(webDist, 'diagram-frame.html'), '<!doctype html><title>Frame</title>');
  await writeFile(join(webDist, 'diagram-frame.js'), '"use strict";');
  config = testConfig(database.url, { ORCH_WEB_DIST: webDist });
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.webDist, { recursive: true, force: true });
});

/*
 * The whole policy the server sends, written out (the preview origin, which
 * depends on the listener's port, aside): widening it is a visible change
 * of this test.
 */
const APP_POLICY =
  "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; " +
  "object-src 'none'; worker-src 'self'; " +
  "img-src 'self' https://camo.githubusercontent.com " +
  'https://private-user-images.githubusercontent.com https://user-images.githubusercontent.com ' +
  'https://github.com/user-attachments/ ' +
  'https://github-production-user-asset-6210df.s3.amazonaws.com ' +
  'https://tile.openstreetmap.org; ' +
  "frame-src 'self' <preview>";

function sentPolicy(response: Response): string {
  return (response.headers.get('content-security-policy') ?? '').replace(
    /(frame-src 'self') https?:\/\/\*\.[a-z0-9.-]+(?::\d+)?$/,
    '$1 <preview>',
  );
}

function expectSecurityHeaders(response: Response) {
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(sentPolicy(response)).toBe(APP_POLICY);
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('referrer-policy')).toBe('same-origin');
}

describe('HTTP security headers', () => {
  it.each([
    ['/', 200, 'text/html'],
    ['/push-worker.js', 200, 'text/javascript'],
    ['/api/auth/me', 200, 'application/json'],
    ['/api/health', 200, 'application/json'],
    ['/api/health/live', 200, 'application/json'],
    ['/api/health/ready', 200, 'application/json'],
    // Metrics are off by default: the route does not exist, even when logged in.
    ['/api/metrics', 404, 'application/json'],
    ['/api/missing', 404, 'application/json'],
  ] as const)('sets the policy on %s', async (path, status, contentType) => {
    const response = await api.request('GET', path);
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toContain(contentType);
    expectSecurityHeaders(response);
  });

  it('gives the diagram frame, and that page only, its own policy: no network, framed by the app', async () => {
    const response = await api.request('GET', DIAGRAM_FRAME_PATH);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; " +
        "form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts",
    );
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    // Its script is an ordinary file of the application.
    const script = await api.request('GET', DIAGRAM_FRAME_SCRIPT_PATH);
    expect(script.headers.get('content-type')).toContain('text/javascript');
    expectSecurityHeaders(script);
  });
});

/** Creates a session and returns it with a connected fake runner that consumed the attach command. */
async function createAttachedSession(name = 'demo') {
  const created = await api.json<SessionDetail>('POST', '/api/sessions', { name });
  const sandboxId = created.sandboxId ?? '';
  await waitForSandboxStart(api, created.id);
  const runner = new FakeRunner(api.baseUrl, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(() => runner.close());
  await runner.connect();
  const attach = await runner.nextCommand('session.attach');
  return { session: created, runner, attach };
}

const readyEvents = (): EventBody[] => [
  { type: 'workspace.ready', payload: { path: '/data/workspace', repoUrl: null, commit: null } },
  {
    type: 'session.ready',
    payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 't' },
  },
];

async function expectReplay(
  sessionId: string,
  status: SessionDetail['status'],
  activity: SessionDetail['activity'],
) {
  const path = `/api/sessions/${sessionId}`;
  const detail = await api.json<SessionDetail>('GET', path);
  const { events } = await api.json<{ events: SessionEvent[] }>('GET', `${path}/events`);
  expect(foldSessionActivity(events)).toEqual({ status: detail.status, activity: detail.activity });
  expect(detail).toMatchObject({ status, activity });
  return events;
}

describe('F19: replay of session status and activity', () => {
  it('replays a stop request and a drained stop', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    let removing!: () => void;
    let finish!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      removing = resolve;
    });
    const finishCleanup = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const providerStop = provider.stop.bind(provider);
    const stop = vi.spyOn(provider, 'stop').mockImplementationOnce(async (...args) => {
      removing();
      await finishCleanup;
      await providerStop(...args);
    });
    try {
      const path = `/api/sessions/${session.id}`;
      const response = await api.json<SessionDetail>('POST', `${path}/stop`);
      // The response must agree with the history before the runner sees the request.
      expect(response.status).toBe('ready');
      await expectReplay(session.id, 'ready', 'idle');
      expect((await api.request('POST', `${path}/prompts`, { text: 'late input' })).status).toBe(
        409,
      );
      await runner.nextCommand('session.detach');
      await runner.emit(session.id, 4, [
        { type: 'session.detached', payload: { reason: 'stop_requested' } },
      ]);
      await cleanupStarted;
      await expectReplay(session.id, 'stopping', 'stopping');
      finish();
      await waitFor(async () => {
        const detail = await api.json<SessionDetail>('GET', path);
        return detail.status === 'stopped' ? detail : undefined;
      }, 'stopped');
      await expectReplay(session.id, 'stopped', 'stopped');
    } finally {
      finish();
      stop.mockRestore();
    }
  });

  it.each([null, 't1'])('replays a fatal driver failure (turn %s)', async (turnId) => {
    const { session, runner } = await createAttachedSession();
    const bodies: EventBody[] =
      turnId === null ? [] : [...readyEvents(), { type: 'turn.started', payload: { turnId } }];
    bodies.push({
      type: 'agent.error',
      payload: { turnId, code: 'driver_unavailable', message: 'Driver exited', fatal: true },
    });
    if (turnId !== null) {
      bodies.push({
        type: 'turn.completed',
        payload: { turnId, stopReason: 'error', usage: null },
      });
    }
    await runner.emit(session.id, 2, bodies);
    expect((await runner.nextCommand('session.detach')).reason).toBe('driver_failed');
    await runner.emit(session.id, bodies.length + 2, [
      { type: 'session.detached', payload: { reason: 'driver_failed' } },
    ]);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'failed' ? detail : undefined;
    }, 'driver failure after drain');
    const events = await expectReplay(session.id, 'failed', 'failed');
    if (turnId !== null) expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: 'session.failed',
      payload: { reason: 'driver_failed', message: 'Driver exited' },
    });
  });

  it('keeps waiting after one of two permission requests resolves', async () => {
    const { session, runner } = await createAttachedSession();
    const request = (requestId: string): EventBody => ({
      type: 'permission.requested',
      payload: {
        requestId,
        turnId: 't1',
        toolCallId: null,
        title: 'Run echo',
        description: null,
        options: [{ optionId: 'no', label: 'Deny', kind: 'reject_once' }],
      },
    });
    const resolve = (requestId: string): EventBody => ({
      type: 'permission.resolved',
      payload: { requestId, turnId: 't1', optionId: null, decision: 'deny', source: 'user' },
    });
    await runner.emit(session.id, 2, [
      ...readyEvents(),
      { type: 'turn.started', payload: { turnId: 't1' } },
      request('p1'),
      request('p2'),
    ]);
    await expectReplay(session.id, 'waiting_permission', 'needs_input');
    await runner.emit(session.id, 7, [resolve('p1'), resolve('p1'), resolve('unknown')]);
    await expectReplay(session.id, 'waiting_permission', 'needs_input');
    await runner.emit(session.id, 10, [resolve('p2')]);
    await expectReplay(session.id, 'running', 'working');
  });
});

describe('auth', () => {
  it('rejects anonymous requests and wrong passwords, accepts the seeded admin', async () => {
    const anonymous = new ApiClient(server.url);
    expect((await anonymous.request('GET', '/api/sessions')).status).toBe(401);
    expect((await anonymous.login(ADMIN_EMAIL, 'wrong-password')).status).toBe(401);
    expect((await anonymous.login('nobody@example.com', 'whatever-pass')).status).toBe(401);
    const response = await anonymous.login();
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toMatch(/orch_sid=.+HttpOnly.+SameSite=Lax/i);
    const me = await anonymous.json<Me>('GET', '/api/auth/me');
    expect(me.email).toBe(ADMIN_EMAIL);
    expect((await anonymous.request('POST', '/api/auth/logout')).status).toBe(204);
    expect((await anonymous.request('GET', '/api/auth/me')).status).toBe(401);
  });

  it('refuses cross-site state-changing requests', async () => {
    const response = await api.request(
      'POST',
      '/api/sessions',
      { name: 'x' },
      { origin: 'https://evil.example' },
    );
    expect(response.status).toBe(403);
  });

  it.each([
    '/api/auth/login',
    '/api/sessions',
    '/api/sessions/00000000-0000-4000-8000-000000000001/prompts',
    '/api/sessions/00000000-0000-4000-8000-000000000001/permissions/p1',
  ])('F16: requires JSON for POST %s', async (path) => {
    const form = await fetch(`${server.url}${path}`, {
      method: 'POST',
      headers: { cookie: api.cookieHeader },
      body: new URLSearchParams({ unexpected: 'field' }),
    });
    expect(form.status).toBe(415);
  });

  it('F16: requires a JSON content type even when a body-required route gets no body', async () => {
    const response = await api.request('POST', '/api/auth/login');
    expect(response.status).toBe(415);
  });

  it('F16: lets bodyless actions omit the content type and accepts a JSON body', async () => {
    const anonymous = new ApiClient(server.url);
    const headers = { origin: server.url };
    expect((await anonymous.request('POST', '/api/auth/logout', undefined, headers)).status).toBe(
      204,
    );
    expect(
      (
        await anonymous.request(
          'POST',
          '/api/auth/logout',
          {},
          {
            ...headers,
            'content-type': 'application/json; charset=utf-8',
          },
        )
      ).status,
    ).toBe(204);
  });

  it('F16: rejects a non-JSON body on a bodyless action', async () => {
    const response = await fetch(`${server.url}/api/auth/logout`, {
      method: 'POST',
      body: 'unexpected',
    });
    expect(response.status).toBe(415);
  });

  it('F16: checks the full origin and ignores forwarded headers on direct requests', async () => {
    const anonymous = new ApiClient(server.url);
    const otherScheme = server.url.replace('http:', 'https:');
    const host = new URL(server.url).host;
    const rejected: Record<string, string>[] = [
      { origin: otherScheme },
      { origin: `${server.url}/path` },
      { origin: 'null' },
      { origin: server.url, 'sec-fetch-site': 'cross-site' },
      {
        origin: otherScheme,
        'x-forwarded-host': host,
        'x-forwarded-proto': 'https',
      },
      { origin: 'http://other.example', 'x-forwarded-host': 'other.example' },
    ];
    for (const headers of rejected) {
      expect(
        (await anonymous.request('POST', '/api/auth/logout', undefined, headers)).status,
        JSON.stringify(headers),
      ).toBe(403);
    }
    const response = await anonymous.request('POST', '/api/auth/logout', undefined, {
      origin: server.url,
      'x-forwarded-host': 'other.example',
      'x-forwarded-proto': 'https',
    });
    expect(response.status).toBe(204);
  });

  it('F16: uses the configured public origin behind a reverse proxy', async () => {
    const proxyDb = await createTestDatabase();
    let proxyServer: RunningServer | undefined;
    try {
      const origin = 'https://app.example:8443';
      proxyServer = await startTestServer(
        testConfig(proxyDb.url, { ORCH_PUBLIC_ORIGIN: origin }),
        new StubSandboxProvider(),
      );
      const anonymous = new ApiClient(proxyServer.url);
      for (const [candidate, status] of [
        [origin, 204],
        ['https://app.example', 403],
        ['http://app.example:8443', 403],
        [proxyServer.url, 403],
      ] as const) {
        const response = await anonymous.request('POST', '/api/auth/logout', undefined, {
          origin: candidate,
        });
        expect(response.status, candidate).toBe(status);
      }
    } finally {
      await proxyServer?.close();
      await proxyDb.drop();
    }
  });

  it('validates input', async () => {
    const response = await api.request('POST', '/api/sessions', { name: '', repoUrl: 'ftp://x' });
    expect(response.status).toBe(400);
  });
});

describe('sessions, event log and runner protocol', () => {
  it('provisions a sandbox, attaches the session and stores runner events idempotently', async () => {
    const { session, runner, attach } = await createAttachedSession();
    expect(session.status).toBe('provisioning');
    expect(attach.nextSeq).toBe(2);
    const spec = provider.specs.get(runner.sandboxId);
    expect(spec?.env.ORCH_SANDBOX_ID).toBe(runner.sandboxId);
    expect(spec?.env.ORCH_SERVER_URL).toBe(config.sandbox.runnerServerUrl);

    const sent = await runner.emit(session.id, 2, readyEvents());
    // Resend the same batch: stored once.
    runner.send({ type: 'events', sessionId: session.id, events: sent });
    await waitFor(
      () => (runner.received.filter((m) => m.type === 'ack').length >= 2 ? true : undefined),
      'ack',
    );

    const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(detail.status).toBe('ready');
    expect(detail.lastSeq).toBe(3);
    expect(detail.sandbox?.status).toBe('running');
    expect(detail.sandbox?.runnerConnected).toBe(true);
    const page = await api.json<{ events: { seq: number; type: string }[] }>(
      'GET',
      `/api/sessions/${session.id}/events?after=0`,
    );
    expect(page.events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'session.created'],
      [2, 'workspace.ready'],
      [3, 'session.ready'],
    ]);
    const list = await api.json<SessionSummary[]>('GET', '/api/sessions');
    expect(list.some((s) => s.id === session.id)).toBe(true);
  });

  it('delivers prompts and permission answers as acked commands, also across reconnects', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());

    const { commandId } = await api.json<CommandAccepted>(
      'POST',
      `/api/sessions/${session.id}/prompts`,
      {
        text: 'hello',
      },
    );
    const prompt = await runner.nextCommand('session.prompt');
    expect(prompt.commandId).toBe(commandId);
    expect(prompt.text).toBe('hello');

    await runner.emit(session.id, 4, [
      { type: 'user.message', payload: { commandId, text: 'hello' } },
      { type: 'turn.started', payload: { turnId: 't1' } },
      {
        type: 'permission.requested',
        payload: {
          turnId: 't1',
          requestId: 'p1',
          toolCallId: null,
          title: 'Run echo',
          description: null,
          options: [
            { optionId: 'yes', label: 'Allow', kind: 'allow_once' },
            { optionId: 'no', label: 'Deny', kind: 'reject_once' },
          ],
        },
      },
    ]);
    expect((await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).status).toBe(
      'waiting_permission',
    );
    expect(
      (
        await api.request('POST', `/api/sessions/${session.id}/permissions/unknown`, {
          decision: 'allow',
        })
      ).status,
    ).toBe(404);

    // The runner disconnects; the answer is stored and delivered when it comes back.
    await runner.close();
    await api.json('POST', `/api/sessions/${session.id}/permissions/p1`, { decision: 'deny' });
    await runner.connect([{ sessionId: session.id, lastSeq: 6 }]);
    expect(runner.welcome?.acked).toContainEqual({ sessionId: session.id, lastSeq: 6 });
    const answer = await runner.nextCommand('session.permission');
    expect(answer).toMatchObject({ requestId: 'p1', decision: 'deny', optionId: 'no' });
  });

  it('F05: refuses a permission answer whose option contradicts its decision', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    await runner.emit(session.id, 4, [
      { type: 'turn.started', payload: { turnId: 't1' } },
      {
        type: 'permission.requested',
        payload: {
          turnId: 't1',
          requestId: 'p1',
          toolCallId: null,
          title: 'Run echo',
          description: null,
          options: [
            { optionId: 'yes', label: 'Allow', kind: 'allow_once' },
            { optionId: 'no', label: 'Deny', kind: 'reject_once' },
          ],
        },
      },
    ]);
    const path = `/api/sessions/${session.id}/permissions/p1`;
    expect((await api.request('POST', path, { decision: 'deny', optionId: 'yes' })).status).toBe(
      409,
    );
    expect((await api.request('POST', path, { decision: 'allow', optionId: 'no' })).status).toBe(
      409,
    );
    expect((await api.request('POST', path, { decision: 'allow', optionId: 'zzz' })).status).toBe(
      409,
    );
    // Nothing contradictory was queued for the runner; a consistent answer goes through.
    await api.json('POST', path, { decision: 'deny', optionId: 'no' });
    const answer = await runner.nextCommand('session.permission');
    expect(answer).toMatchObject({ decision: 'deny', optionId: 'no' });
    expect(
      runner.received.some((m) => m.type === 'command' && m.command.kind === 'session.permission'),
    ).toBe(false);
  });

  it('streams history then live events over SSE and resumes after Last-Event-ID', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());

    const sse = new SseReader();
    await sse.open(`${api.baseUrl}/api/sessions/${session.id}/stream`, api.cookieHeader);
    cleanups.push(() => sse.close());
    await waitFor(() => (sse.events.length >= 3 ? true : undefined), 'history replay');
    expect(sse.statuses[0]?.status).toBe('ready');

    await runner.emit(session.id, 4, [
      { type: 'turn.started', payload: { turnId: 't1' } },
      { type: 'assistant.delta', payload: { turnId: 't1', messageId: 'm1', text: 'Hi' } },
    ]);
    await waitFor(() => (sse.events.length >= 5 ? true : undefined), 'live events');
    expect(sse.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    await waitFor(
      () => (sse.statuses.some((s) => s.status === 'running') ? true : undefined),
      'status',
    );

    const resumed = new SseReader();
    await resumed.open(`${api.baseUrl}/api/sessions/${session.id}/stream`, api.cookieHeader, 3);
    cleanups.push(() => resumed.close());
    await waitFor(() => (resumed.events.length >= 2 ? true : undefined), 'resumed events');
    expect(resumed.events.map((e) => e.seq)).toEqual([4, 5]);
  });

  it('does not lose events across a server restart and resynchronises the runner', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    await runner.emit(session.id, 4, [{ type: 'turn.started', payload: { turnId: 't1' } }]);

    await server.close();
    await waitFor(
      () => (runner.socket?.readyState === 3 ? true : undefined),
      'runner socket closed',
    );
    server = await startTestServer(config, provider);
    api = new ApiClient(server.url);
    await api.login();

    // The runner produced seq 5..7 while the server was down and resends from welcome.acked.
    const reconnected = new FakeRunner(
      api.baseUrl,
      runner.sandboxId,
      provider.tokenOf(runner.sandboxId),
    );
    cleanups.push(() => reconnected.close());
    await reconnected.connect([{ sessionId: session.id, lastSeq: 7 }]);
    expect(reconnected.welcome?.acked).toContainEqual({ sessionId: session.id, lastSeq: 4 });
    await reconnected.emit(session.id, 5, [
      { type: 'assistant.delta', payload: { turnId: 't1', messageId: 'm1', text: 'a' } },
      { type: 'assistant.delta', payload: { turnId: 't1', messageId: 'm1', text: 'b' } },
      { type: 'turn.completed', payload: { turnId: 't1', stopReason: 'end_turn', usage: null } },
    ]);
    const page = await api.json<{ events: { seq: number }[] }>(
      'GET',
      `/api/sessions/${session.id}/events`,
    );
    expect(page.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).status).toBe(
      'ready',
    );
  });

  it('forces a resync when a batch skips a seq', async () => {
    const { session, runner } = await createAttachedSession();
    runner.send({
      type: 'events',
      sessionId: session.id,
      events: [
        { seq: 5, type: 'turn.started', payload: { turnId: 'x' }, ts: new Date().toISOString() },
      ],
    });
    await waitFor(
      () => (runner.socket?.readyState === 3 ? true : undefined),
      'socket closed on gap',
    );
    expect(runner.received.some((m) => m.type === 'error' && m.code === 'resync')).toBe(true);
    const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(detail.lastSeq).toBe(1);
  });

  it('F09: accepts an event larger than one frame, sent in chunks', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    const output = 'big output line\n'.repeat(Math.ceil((MAX_FRAME_BYTES * 1.2) / 16));
    const event: SessionEvent = {
      seq: 4,
      type: 'tool.result',
      payload: {
        turnId: 't',
        toolCallId: 'c',
        status: 'completed',
        output,
        truncated: false,
        blobKey: null,
      },
      ts: new Date().toISOString(),
    };
    for (const frame of planEventFrames(session.id, [event])) runner.send(frame);
    await waitFor(
      () => ((runner.acked.get(session.id) ?? 0) >= 4 ? true : undefined),
      'ack of the chunked event',
    );
    const full = await api.request('GET', `/api/sessions/${session.id}/events/4/output`);
    expect((await full.text()).length).toBe(output.length);
    // The connection is still usable afterwards.
    await runner.emit(session.id, 5, [{ type: 'turn.started', payload: { turnId: 't2' } }]);
  });

  it('stores large tool outputs in the blob store and serves them in full', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    const output = 'x'.repeat(5000);
    await runner.emit(session.id, 4, [
      { type: 'turn.started', payload: { turnId: 't' } },
      {
        type: 'tool.result',
        payload: {
          turnId: 't',
          toolCallId: 'c',
          status: 'completed',
          output,
          truncated: false,
          blobKey: null,
        },
      },
    ]);
    const page = await api.json<{
      events: { seq: number; payload: { output?: string; truncated?: boolean } }[];
    }>('GET', `/api/sessions/${session.id}/events?after=4`);
    expect(page.events[0]?.payload.truncated).toBe(true);
    expect(page.events[0]?.payload.output?.length).toBe(1024);
    const full = await api.request('GET', `/api/sessions/${session.id}/events/5/output`);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toContain('text/plain');
    expectSecurityHeaders(full);
    expect(await full.text()).toBe(output);
  });
});

describe('stop, crash and delete', () => {
  it('stops a session: detach, container removed, volume kept, stopped event', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    const stopping = await api.json<SessionDetail>('POST', `/api/sessions/${session.id}/stop`);
    expect(stopping.status).toBe('ready');
    const detach = await runner.nextCommand('session.detach');
    expect(detach.reason).toBe('stop_requested');
    await runner.emit(session.id, 4, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);

    const stopped = await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'stopped' ? detail : undefined;
    }, 'stopped');
    expect(stopped.sandbox?.status).toBe('stopped');
    expect(provider.removed).toContainEqual({ sandboxId: runner.sandboxId, removeVolume: false });
    const page = await api.json<{ events: { type: string }[] }>(
      'GET',
      `/api/sessions/${session.id}/events`,
    );
    expect(page.events.at(-1)?.type).toBe('session.stopped');

    // The stopped sandbox's runner can send nothing late (SEC-15): its
    // connection is closed and its token refused.
    await waitFor(
      () => (runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
      'runner connection closed',
    );
    await expect(runner.connect()).rejects.toThrow('HTTP 401');
    // Ingest itself still refuses late events once the session is terminal.
    const late = await server.app.get(EventLogService).ingestRunnerEvents(
      runner.sandboxId,
      session.id,
      [
        {
          seq: 6,
          ts: new Date().toISOString(),
          type: 'turn.started',
          payload: { turnId: 'late' },
        },
      ],
      () => true,
    );
    expect(late).toMatchObject({ closedReason: 'session is stopped', upToSeq: 5 });
    expect(
      (
        await api.json<{ events: { type: string }[] }>('GET', `/api/sessions/${session.id}/events`)
      ).events.at(-1)?.type,
    ).toBe('session.stopped');
    expect(
      (await api.request('POST', `/api/sessions/${session.id}/prompts`, { text: 'hi' })).status,
    ).toBe(409);

    // Delete removes the volume and the history.
    expect((await api.request('DELETE', `/api/sessions/${session.id}`)).status).toBe(204);
    expect(provider.removed).toContainEqual({ sandboxId: runner.sandboxId, removeVolume: true });
    expect((await api.request('GET', `/api/sessions/${session.id}`)).status).toBe(404);
  });

  it('stops even when the runner never detaches', async () => {
    const { session } = await createAttachedSession();
    await api.json('POST', `/api/sessions/${session.id}/stop`);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'stopped' ? true : undefined;
    }, 'stopped after timeout');
    expect((await expectReplay(session.id, 'stopped', 'stopped')).at(-2)?.type).toBe(
      'session.history_incomplete',
    );
  });

  it('F03: a drained stop records no loss marker; a forced stop does', async () => {
    const drained = await createAttachedSession();
    await drained.runner.emit(drained.session.id, 2, readyEvents());
    await api.json('POST', `/api/sessions/${drained.session.id}/stop`);
    await drained.runner.nextCommand('session.detach');
    await drained.runner.emit(drained.session.id, 4, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    const forced = await createAttachedSession();
    await forced.runner.emit(forced.session.id, 2, readyEvents());
    await api.json('POST', `/api/sessions/${forced.session.id}/stop`);
    for (const id of [drained.session.id, forced.session.id]) {
      await waitFor(async () => {
        const detail = await api.json<SessionDetail>('GET', `/api/sessions/${id}`);
        return detail.status === 'stopped' ? true : undefined;
      }, 'stopped');
    }
    const typesOf = async (id: string) =>
      (
        await api.json<{ events: { type: string }[] }>('GET', `/api/sessions/${id}/events`)
      ).events.map((e) => e.type);
    expect(await typesOf(drained.session.id)).not.toContain('session.history_incomplete');
    expect((await typesOf(forced.session.id)).slice(-2)).toEqual([
      'session.history_incomplete',
      'session.stopped',
    ]);
  });

  it('F03: no loss marker for a session that no runner ever held', async () => {
    // No runner connects: the attach is never acknowledged, no runner event exists.
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'never held' });
    await api.json('POST', `/api/sessions/${session.id}/stop`);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'stopped' ? true : undefined;
    }, 'stopped');
    const page = await api.json<{ events: { type: string }[] }>(
      'GET',
      `/api/sessions/${session.id}/events`,
    );
    expect(page.events.map((e) => e.type)).toEqual(['session.created', 'session.stopped']);
  });

  it('F03: a crash records a loss marker before session.crashed', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    provider.states.delete(runner.sandboxId);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'crashed' ? true : undefined;
    }, 'crash');
    const page = await api.json<{ events: { type: string; payload: Record<string, unknown> }[] }>(
      'GET',
      `/api/sessions/${session.id}/events`,
    );
    expect(page.events.at(-2)).toMatchObject({
      type: 'session.history_incomplete',
      payload: { reason: 'crash', lastStoredSeq: 3 },
    });
    expect(page.events.at(-1)?.type).toBe('session.crashed');
  });

  it('records an OOM kill as a crash with its reason', async () => {
    const { session, runner } = await createAttachedSession();
    await runner.emit(session.id, 2, readyEvents());
    provider.states.set(runner.sandboxId, {
      status: 'exited',
      exitCode: 137,
      oomKilled: true,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    const crashed = await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'crashed' ? detail : undefined;
    }, 'crash detection');
    expect(crashed.sandbox?.status).toBe('crashed');
    const page = await api.json<{ events: { type: string; payload: Record<string, unknown> }[] }>(
      'GET',
      `/api/sessions/${session.id}/events`,
    );
    expect(page.events.at(-1)).toMatchObject({
      type: 'session.crashed',
      payload: { reason: 'oom_killed', exitCode: 137, oomKilled: true },
    });
  });

  it('records a vanished container as a crash', async () => {
    const { session, runner } = await createAttachedSession();
    provider.states.delete(runner.sandboxId);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'crashed' ? true : undefined;
    }, 'crash detection');
  });

  it('fails the session when provisioning fails', async () => {
    provider.failCreateWith = new Error('No such image: orch-sandbox:missing');
    try {
      const created = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'broken' });
      const failed = await waitFor(async () => {
        const detail = await api.json<SessionDetail>('GET', `/api/sessions/${created.id}`);
        return detail.status === 'failed' ? detail : undefined;
      }, 'provision failure');
      expect(failed.sandbox?.status).toBe('failed');
    } finally {
      provider.failCreateWith = null;
    }
  });

  it('survives a client resetting a refused runner upgrade', async () => {
    const { port } = new URL(api.baseUrl);
    const epochHeaders = Object.entries(RUNNER_EPOCH_HEADERS)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('');
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => {
        const socket = connect(Number(port), '127.0.0.1', () => {
          socket.write(
            'GET /api/runner HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
              'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              epochHeaders +
              'Authorization: Bearer nope\r\n\r\n',
          );
          socket.resetAndDestroy();
          resolve();
        });
      });
    }
    await waitFor(
      async () => ((await fetch(`${api.baseUrl}/api/health`)).ok ? true : undefined),
      'health',
    );
  });

  it('rejects runners with an unknown token', async () => {
    const runner = new FakeRunner(api.baseUrl, '00000000-0000-4000-8000-000000000000', 'bad-token');
    await expect(runner.connect()).rejects.toThrow(/401/);
  });
});
