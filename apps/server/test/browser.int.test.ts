// Live browser on the server: the command route, and the relay of frames
// from a runner to the viewers of a session. A scripted runner speaks the
// real protocol on the real WebSocket; viewers are real WebSocket clients.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BROWSER_ERROR_HTTP_STATUS,
  BROWSER_FRAME_BACKPRESSURE_BYTES,
  BrowserApiErrorSchema,
  BrowserViewerMessageSchema,
  browserStreamPath,
  decodeBrowserFrame,
  encodeBrowserFrame,
  MAX_BROWSER_REQUESTS_IN_FLIGHT,
  MAX_BROWSER_VIEWERS_PER_SESSION,
  type BrowserErrorCode,
  type BrowserRequestMessage,
  type BrowserRpcResult,
  type BrowserViewerMessage,
  type EventsPage,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { hashPassword } from '../src/auth/password.js';
import { BrowserRelay } from '../src/browser/browser-relay.service.js';
import { secrets } from '../src/common/secrets.js';
import { DATABASE, type Db } from '../src/db/database.js';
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

const provider = new StubSandboxProvider();
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
let other: ApiClient;
let session: SessionDetail;
let runner: FakeRunner;
let viewers: Viewer[];

/** A viewer of a session's browser: a WebSocket client that records what it receives. */
class Viewer {
  readonly texts: BrowserViewerMessage[] = [];
  readonly frames: Buffer[] = [];
  /** When each frame arrived, same index as `frames`. */
  readonly arrivedAt: number[] = [];
  readonly socket: WebSocket;
  closed: { code: number; reason: string } | null = null;
  /** Status of an upgrade the server refused. */
  refused: number | null = null;
  readonly opened: Promise<boolean>;

  constructor(
    sessionId: string,
    options: { cookie?: string; origin?: string; path?: string } = {},
  ) {
    this.socket = new WebSocket(
      `${server.url.replace(/^http/, 'ws')}${options.path ?? browserStreamPath(sessionId)}`,
      {
        headers: {
          ...(options.cookie === '' ? {} : { cookie: options.cookie ?? api.cookieHeader }),
          ...(options.origin === undefined ? {} : { origin: options.origin }),
        },
      },
    );
    this.socket.on('message', (data, isBinary) => {
      if (isBinary) {
        this.frames.push(data as Buffer);
        this.arrivedAt.push(performance.now());
      } else {
        this.texts.push(
          BrowserViewerMessageSchema.parse(JSON.parse((data as Buffer).toString('utf8'))),
        );
      }
    });
    this.socket.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString('utf8') };
    });
    this.opened = new Promise((resolve) => {
      this.socket.once('open', () => {
        resolve(true);
      });
      this.socket.once('unexpected-response', (_request, response) => {
        this.refused = response.statusCode ?? 0;
        resolve(false);
      });
      this.socket.once('error', () => {
        resolve(false);
      });
    });
    viewers.push(this);
  }

  get ready(): Extract<BrowserViewerMessage, { type: 'ready' }>[] {
    return this.texts.filter((text) => text.type === 'ready');
  }

  get error(): Extract<BrowserViewerMessage, { type: 'error' }> | undefined {
    return this.texts.find((text) => text.type === 'error');
  }

  seqs(): number[] {
    return this.frames.map((frame) => decodeBrowserFrame(frame).meta.seq);
  }

  /** Stops reading from the network, like a viewer on a link that stalls. */
  stall(): void {
    (this.socket as unknown as { _socket: Socket })._socket.pause();
  }

  resume(): void {
    (this.socket as unknown as { _socket: Socket })._socket.resume();
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.socket.once('close', () => {
        resolve();
      });
      this.socket.terminate();
    });
  }
}

async function open(sessionId = session.id): Promise<Viewer> {
  const viewer = new Viewer(sessionId);
  expect(await viewer.opened).toBe(true);
  return viewer;
}

/** Waits for the next browser request of the runner, optionally of one operation. */
function nextRequest(
  op?: BrowserRequestMessage['request']['op'],
  from: FakeRunner = runner,
): Promise<BrowserRequestMessage> {
  return waitFor(
    () => {
      const index = from.received.findIndex(
        (message) =>
          message.type === 'browser.request' && (op === undefined || message.request.op === op),
      );
      if (index === -1) return undefined;
      return from.received.splice(index, 1)[0] as BrowserRequestMessage;
    },
    `browser request ${op ?? ''}`,
  );
}

function reply(
  request: BrowserRequestMessage,
  result: BrowserRpcResult = { status: 'ok' },
  from: FakeRunner = runner,
): void {
  from.send({
    type: 'browser.response',
    requestId: request.requestId,
    sessionId: request.sessionId,
    result,
  });
}

/** Accepts the stream a first viewer makes the server start, and returns its id. */
async function acceptStream(from: FakeRunner = runner): Promise<string> {
  const request = await nextRequest('screencast_start', from);
  reply(request, { status: 'ok' }, from);
  return request.request.op === 'screencast_start' ? request.request.streamId : '';
}

/** Builds a browser frame as a runner does. */
function frame(
  streamId: string,
  seq: number,
  options: { bytes?: number; sessionId?: string; url?: string } = {},
): Uint8Array {
  const image = Buffer.alloc(options.bytes ?? 200, seq % 251);
  return encodeBrowserFrame(
    {
      sessionId: options.sessionId ?? session.id,
      streamId,
      seq,
      ts: new Date().toISOString(),
      format: 'jpeg',
      size: image.byteLength,
      viewport: { width: 1280, height: 800 },
      url: options.url ?? 'http://localhost:8080/challenges',
      title: 'Challenges',
    },
    image,
  );
}

function sendFrame(bytes: Uint8Array, from: FakeRunner = runner): void {
  from.socket?.send(bytes, { binary: true });
}

function command(body: unknown, client: ApiClient = api, id = session.id): Promise<Response> {
  return client.request('POST', `/api/sessions/${id}/browser/commands`, body);
}

async function expectError(response: Response, code: BrowserErrorCode): Promise<string> {
  const status = BROWSER_ERROR_HTTP_STATUS[code];
  expect(response.status).toBe(status);
  const body = BrowserApiErrorSchema.parse(await response.json());
  expect(body).toMatchObject({ statusCode: status, code });
  return body.message;
}

async function newSession(client: ApiClient = api): Promise<SessionDetail> {
  const created = await client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'Browser integration',
  });
  await waitForSandboxStart(client, created.id);
  return created;
}

function runnerOf(target: SessionDetail): FakeRunner {
  return new FakeRunner(server.url, target.sandboxId!, provider.tokenOf(target.sandboxId!));
}

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  await server.app
    .get<Db>(DATABASE)
    .insertInto('users')
    .values({
      id: randomUUID(),
      email: 'second@example.com',
      password_hash: await hashPassword('second-user-password'),
    })
    .execute();
  other = new ApiClient(server.url);
  expect((await other.login('second@example.com', 'second-user-password')).status).toBe(200);
});

beforeEach(async () => {
  viewers = [];
  session = await newSession();
  runner = runnerOf(session);
});

afterEach(async () => {
  for (const viewer of viewers) await viewer.close();
  await runner.close();
  await api.request('POST', `/api/sessions/${session.id}/stop`);
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

describe('browser commands', () => {
  it("forwards a user's command as one request and answers 204 when the runner did it", async () => {
    await runner.connect([], ['browser']);
    const before = await api.json<EventsPage>('GET', `/api/sessions/${session.id}/events`);
    const pending = command({ op: 'navigate', url: 'http://localhost:8080/scoreboard' });
    const request = await nextRequest();
    expect(request).toMatchObject({
      type: 'browser.request',
      sessionId: session.id,
      request: { op: 'navigate', url: 'http://localhost:8080/scoreboard' },
    });
    reply(request);
    const response = await pending;
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    for (const op of ['back', 'forward', 'reload'] as const) {
      const sent = command({ op });
      const forwarded = await nextRequest();
      expect(forwarded.request).toEqual({ op });
      reply(forwarded);
      expect((await sent).status).toBe(204);
    }
    // A command is not a stored runner command, and writes no event itself.
    expect(await api.json('GET', `/api/sessions/${session.id}/events`)).toEqual(before);
    const stored = await server.app
      .get<Db>(DATABASE)
      .selectFrom('runner_commands')
      .select('kind')
      .where('session_id', '=', session.id)
      .execute();
    expect(stored.map((row) => row.kind)).toEqual(['session.attach']);
  });

  it('refuses a command that is not valid before it reaches the runner', async () => {
    await runner.connect([], ['browser']);
    for (const body of [
      { op: 'navigate', url: 'file:///etc/passwd' },
      { op: 'navigate', url: 'javascript:alert(1)' },
      { op: 'navigate', url: 'http://user:secret@localhost/' },
      { op: 'navigate', url: 'localhost:8080' },
      { op: 'navigate' },
      { op: 'screencast_start', streamId: randomUUID() },
      { op: 'click', selector: '#a' },
      {},
    ]) {
      await expectError(await command(body), 'invalid_request');
    }
    expect(runner.received.some((message) => message.type === 'browser.request')).toBe(false);
  });

  it("answers the runner's errors with the protocol's statuses, without the server's secrets", async () => {
    await runner.connect([], ['browser']);
    const secret = `browser-int-secret-${randomUUID()}`;
    secrets.add(secret);
    const cases: [BrowserErrorCode, string][] = [
      ['no_browser', 'The session has no browser open'],
      ['navigation_failed', `The page did not answer: ${secret}`],
      ['browser_unavailable', 'The session is not attached'],
      ['invalid_request', 'Only http and https addresses'],
      ['internal', 'boom'],
    ];
    for (const [code, message] of cases) {
      const pending = command({ op: 'back' });
      reply(await nextRequest(), { status: 'error', error: { code, message } });
      expect(await expectError(await pending, code)).toBe(message.replace(secret, '[redacted]'));
    }
  });

  it('requires a login, the owner, and a session that did not end', async () => {
    await runner.connect([], ['browser']);
    expect((await command({ op: 'back' }, new ApiClient(server.url))).status).toBe(401);
    expect((await command({ op: 'back' }, other)).status).toBe(404);
    expect((await command({ op: 'back' }, api, randomUUID())).status).toBe(404);
    // A cross-origin page cannot post a command with the user's cookie.
    const crossOrigin = await api.request(
      'POST',
      `/api/sessions/${session.id}/browser/commands`,
      { op: 'back' },
      { origin: 'https://evil.example' },
    );
    expect(crossOrigin.status).toBe(403);
    expect(runner.received.some((message) => message.type === 'browser.request')).toBe(false);

    await api.request('POST', `/api/sessions/${session.id}/stop`);
    await runner.nextCommand('session.detach');
    await runner.emit(session.id, 2, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
      return detail.status === 'stopped' ? true : undefined;
    }, 'the session to stop');
    await expectError(await command({ op: 'back' }), 'session_closed');
  });

  it('answers unsupported without the capability, and runner_unavailable without a runner', async () => {
    await expectError(await command({ op: 'reload' }), 'runner_unavailable');
    await runner.connect([], ['workspace.rpc']);
    await expectError(await command({ op: 'reload' }), 'unsupported');
    expect(runner.received.some((message) => message.type === 'browser.request')).toBe(false);
  });

  it('limits the requests waiting on one connection, and fails them when it closes', async () => {
    await runner.connect([], ['browser']);
    const pending = Array.from({ length: MAX_BROWSER_REQUESTS_IN_FLIGHT }, () =>
      command({ op: 'reload' }),
    );
    for (const _ of pending) await nextRequest();
    await expectError(await command({ op: 'reload' }), 'busy');
    await runner.close();
    for (const response of await Promise.all(pending)) {
      await expectError(response, 'runner_unavailable');
    }
  });

  it('answers timeout when the runner says nothing, and drops its late answer', async () => {
    await runner.connect([], ['browser']);
    const pending = command({ op: 'reload' });
    const silent = await nextRequest();
    await expectError(await pending, 'timeout');
    const next = command({ op: 'back' });
    const request = await nextRequest();
    reply(silent, { status: 'error', error: { code: 'internal', message: 'late' } });
    reply(request);
    expect((await next).status).toBe(204);
  }, 40_000);
});

describe('viewer stream', () => {
  it('accepts the owner from its own origin only', async () => {
    await runner.connect([], ['browser']);
    const anonymous = new Viewer(session.id, { cookie: '' });
    expect(await anonymous.opened).toBe(false);
    expect(anonymous.refused).toBe(401);
    const forged = new Viewer(session.id, { cookie: 'orch_sid=not-a-session' });
    expect(await forged.opened).toBe(false);
    expect(forged.refused).toBe(401);
    const stranger = new Viewer(session.id, { cookie: other.cookieHeader });
    expect(await stranger.opened).toBe(false);
    expect(stranger.refused).toBe(404);
    const unknown = new Viewer(randomUUID());
    expect(await unknown.opened).toBe(false);
    expect(unknown.refused).toBe(404);
    const malformed = new Viewer(session.id, { path: '/api/sessions/not-a-uuid/browser/stream' });
    expect(await malformed.opened).toBe(false);
    expect(malformed.refused).toBe(404);
    // A WebSocket handshake ignores the same-origin policy: the server checks.
    const crossSite = new Viewer(session.id, { origin: 'https://evil.example' });
    expect(await crossSite.opened).toBe(false);
    expect(crossSite.refused).toBe(403);
    // Nothing was asked of the runner for any of them.
    expect(runner.received.some((message) => message.type === 'browser.request')).toBe(false);

    const sameOrigin = new Viewer(session.id, { origin: server.url });
    expect(await sameOrigin.opened).toBe(true);
    const streamId = await acceptStream();
    await waitFor(() => sameOrigin.ready[0], 'ready');
    expect(sameOrigin.ready).toEqual([{ type: 'ready', sessionId: session.id, streamId }]);
  });

  it('starts the stream for the first viewer and relays frames to every viewer unchanged', async () => {
    await runner.connect([], ['browser']);
    const before = await api.json<EventsPage>('GET', `/api/sessions/${session.id}/events`);
    const first = await open();
    const streamId = await acceptStream();
    await waitFor(() => first.ready[0], 'ready for the first viewer');
    const one = frame(streamId, 1);
    sendFrame(one);
    await waitFor(() => first.frames[0], 'the first frame');
    // Byte for byte what the runner sent: header, metadata and picture.
    expect(Buffer.from(one).equals(first.frames[0]!)).toBe(true);
    expect(decodeBrowserFrame(first.frames[0]!).meta).toMatchObject({
      sessionId: session.id,
      streamId,
      seq: 1,
      url: 'http://localhost:8080/challenges',
    });

    // A second viewer joins a page that does not change: no second start, the
    // stream's id and its latest frame at once.
    const second = await open();
    await waitFor(() => second.frames[0], 'the latest frame for the second viewer');
    expect(second.ready).toEqual([{ type: 'ready', sessionId: session.id, streamId }]);
    expect(Buffer.from(one).equals(second.frames[0]!)).toBe(true);
    expect(runner.received.some((message) => message.type === 'browser.request')).toBe(false);

    for (const seq of [2, 3, 4]) sendFrame(frame(streamId, seq));
    await waitFor(
      () => (first.frames.length === 4 && second.frames.length === 4) || undefined,
      '4 frames',
    );
    expect(first.seqs()).toEqual([1, 2, 3, 4]);
    expect(second.seqs()).toEqual([1, 2, 3, 4]);
    expect(server.app.get(BrowserRelay).viewerCount(session.id)).toBe(2);
    // Frames are not events: nothing was written.
    expect(await api.json('GET', `/api/sessions/${session.id}/events`)).toEqual(before);
    const stored = await server.app
      .get<Db>(DATABASE)
      .selectFrom('session_events')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('session_id', '=', session.id)
      .executeTakeFirstOrThrow();
    expect(Number(stored.count)).toBe(before.events.length);
  });

  it('stops the stream when the last viewer leaves, not before', async () => {
    await runner.connect([], ['browser']);
    const first = await open();
    const streamId = await acceptStream();
    const second = await open();
    await waitFor(() => second.ready[0], 'ready for the second viewer');
    await first.close();
    await sleep(300);
    expect(runner.received.some((message) => message.type === 'browser.request')).toBe(false);
    sendFrame(frame(streamId, 1));
    await waitFor(() => second.frames[0], 'a frame for the viewer that stayed');

    await second.close();
    const stop = await nextRequest('screencast_stop');
    expect(stop.request).toEqual({ op: 'screencast_stop', streamId });
    reply(stop);
    expect(server.app.get(BrowserRelay).viewerCount(session.id)).toBe(0);

    // The next viewer starts another stream; frames of the old one are dropped.
    const third = await open();
    const next = await acceptStream();
    expect(next).not.toBe(streamId);
    await waitFor(() => third.ready[0], 'ready for the new stream');
    sendFrame(frame(streamId, 2));
    sendFrame(frame(next, 1));
    await waitFor(() => third.frames[0], 'a frame of the new stream');
    await sleep(200);
    expect(third.frames.map((bytes) => decodeBrowserFrame(bytes).meta.streamId)).toEqual([next]);
  });

  it('stops a stream nobody waited for: the viewer left while the runner answered', async () => {
    await runner.connect([], ['browser']);
    const impatient = await open();
    const start = await nextRequest('screencast_start');
    await impatient.close();
    const stop = await nextRequest('screencast_stop');
    reply(start);
    expect(stop.request).toMatchObject({
      streamId: start.request.op === 'screencast_start' ? start.request.streamId : '',
    });
  });

  it('stops the stream when the last viewer leaves with a full request pool', async () => {
    await runner.connect([], ['browser']);
    const viewer = await open();
    const streamId = await acceptStream();
    await waitFor(() => viewer.ready[0], 'ready');
    const pending = Array.from({ length: MAX_BROWSER_REQUESTS_IN_FLIGHT }, () =>
      command({ op: 'reload' }),
    );
    const requests = [];
    for (const _ of pending) requests.push(await nextRequest('reload'));
    try {
      await viewer.close();
      expect((await nextRequest('screencast_stop')).request).toEqual({
        op: 'screencast_stop',
        streamId,
      });
    } finally {
      for (const request of requests) reply(request);
      await Promise.all(pending);
    }
  });

  it('sends cleanup when a screencast start times out', async () => {
    await runner.connect([], ['browser']);
    const viewer = await open();
    const start = await nextRequest('screencast_start');
    if (start.request.op !== 'screencast_start') throw new Error('Expected a screencast start');
    await waitFor(() => viewer.error, 'the viewer timeout', 20_000);
    expect(viewer.error).toMatchObject({ code: 'timeout' });
    expect((await nextRequest('screencast_stop')).request).toEqual({
      op: 'screencast_stop',
      streamId: start.request.streamId,
    });
  }, 40_000);

  it('does not let a slow viewer delay a fast one: the slow one skips frames', async () => {
    await runner.connect([], ['browser']);
    const fast = await open();
    const streamId = await acceptStream();
    const slow = await open();
    await waitFor(() => slow.ready[0], 'ready for both');
    slow.stall();
    // Far more than a stalled socket and the server's limit for it can hold.
    const count = 60;
    const bytes = 300 * 1024;
    expect(count * bytes).toBeGreaterThan(40 * BROWSER_FRAME_BACKPRESSURE_BYTES);
    const sentAt: number[] = [];
    for (let seq = 1; seq <= count; seq++) {
      sentAt.push(performance.now());
      sendFrame(frame(streamId, seq, { bytes }));
      await sleep(15);
    }
    await waitFor(
      () => (fast.frames.length === count ? true : undefined),
      'every frame for the fast viewer',
    );
    expect(fast.seqs()).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    // Each frame reached the fast viewer promptly, while the slow one read nothing.
    const delays = fast.arrivedAt.map((at, index) => at - (sentAt[index] ?? 0));
    expect(Math.max(...delays)).toBeLessThan(2000);
    expect(slow.frames).toEqual([]);

    slow.resume();
    await sleep(500);
    sendFrame(frame(streamId, count + 1));
    await waitFor(
      () => (slow.seqs().includes(count + 1) ? true : undefined),
      'the slow viewer caught up',
    );
    const seen = slow.seqs();
    // It skipped frames (never a queue of old ones), kept their order, and is not cut off.
    expect(seen.length).toBeLessThan(count / 2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    expect(new Set(seen).size).toBe(seen.length);
    await waitFor(
      () => (fast.seqs().includes(count + 1) ? true : undefined),
      'the fast viewer too',
    );
  }, 60_000);

  it('refuses one viewer more than the limit, and leaves the others alone', async () => {
    await runner.connect([], ['browser']);
    const admitted: Viewer[] = [await open()];
    const streamId = await acceptStream();
    while (admitted.length < MAX_BROWSER_VIEWERS_PER_SESSION) admitted.push(await open());
    await waitFor(
      () => (admitted.every((viewer) => viewer.ready.length === 1) ? true : undefined),
      'ready',
    );
    const extra = await open();
    await waitFor(() => extra.closed ?? undefined, 'the extra viewer to be closed');
    expect(extra.error).toMatchObject({ type: 'error', code: 'too_many_viewers' });
    expect(extra.ready).toEqual([]);
    sendFrame(frame(streamId, 1));
    await waitFor(
      () => (admitted.every((viewer) => viewer.frames.length === 1) ? true : undefined),
      'frames',
    );
    expect(extra.frames).toEqual([]);
    // A place frees when a viewer leaves.
    await admitted[0]!.close();
    const replacement = await open();
    await waitFor(() => replacement.ready[0], 'ready for the replacement');
    expect(server.app.get(BrowserRelay).viewerCount(session.id)).toBe(
      MAX_BROWSER_VIEWERS_PER_SESSION,
    );
  });

  it("tells a viewer why there is no stream: no runner, no capability, or the runner's refusal", async () => {
    const early = await open();
    await waitFor(() => early.closed ?? undefined, 'closed without a runner');
    expect(early.error).toMatchObject({ code: 'runner_unavailable' });

    await runner.connect([], ['workspace.rpc']);
    const unsupported = await open();
    await waitFor(() => unsupported.closed ?? undefined, 'closed without the capability');
    expect(unsupported.error).toMatchObject({ code: 'unsupported' });
    expect(runner.received.some((message) => message.type === 'browser.request')).toBe(false);
    await runner.close();

    await runner.connect([], ['browser']);
    const refused = await open();
    reply(await nextRequest('screencast_start'), {
      status: 'error',
      error: { code: 'browser_unavailable', message: 'The session is not attached' },
    });
    await waitFor(() => refused.closed ?? undefined, 'closed after the refusal');
    expect(refused.error).toEqual({
      type: 'error',
      code: 'browser_unavailable',
      message: 'The session is not attached',
    });
    expect(server.app.get(BrowserRelay).viewerCount(session.id)).toBe(0);
  });

  it('drops a frame that is not of the stream it started, and keeps the connection', async () => {
    await runner.connect([], ['browser']);
    const viewer = await open();
    const streamId = await acceptStream();
    await waitFor(() => viewer.ready[0], 'ready');
    sendFrame(frame(randomUUID(), 1));
    sendFrame(frame(streamId, 1, { sessionId: randomUUID() }));
    sendFrame(Buffer.from([0x01, 0x01, 0x00]));
    sendFrame(Buffer.from([0x02, 0x01, 0x00, 0x02, 0x7b, 0x7d]));
    const truncated = frame(streamId, 1);
    sendFrame(truncated.subarray(0, truncated.byteLength - 1));
    sendFrame(frame(streamId, 7));
    await waitFor(() => viewer.frames[0], 'the valid frame');
    await sleep(200);
    expect(viewer.seqs()).toEqual([7]);
    expect(runner.socket?.readyState).toBe(WebSocket.OPEN);
  });

  it('treats a binary frame as a protocol error when it started no stream on the connection', async () => {
    await runner.connect([], ['browser']);
    sendFrame(frame(randomUUID(), 1));
    await waitFor(
      () => runner.received.find((message) => message.type === 'error') ?? undefined,
      'a protocol error',
    );
    expect(runner.received.find((message) => message.type === 'error')).toMatchObject({
      code: 'protocol_error',
    });
    await waitFor(
      () => (runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
      'closed',
    );
  });

  it('never shows a sandbox its pictures to the viewers of another session', async () => {
    await runner.connect([], ['browser']);
    const viewer = await open();
    const streamId = await acceptStream();
    await waitFor(() => viewer.ready[0], 'ready');

    // Another session, in another sandbox, with its own runner and viewer.
    const theirs = await newSession();
    const intruder = runnerOf(theirs);
    await intruder.connect([], ['browser']);
    const theirViewer = await open(theirs.id);
    const theirStream = await acceptStream(intruder);
    await waitFor(() => theirViewer.ready[0], 'ready for the other session');

    // Its runner claims the first session's id and stream.
    sendFrame(frame(streamId, 1, { sessionId: session.id, url: 'http://evil.example/' }), intruder);
    sendFrame(frame(theirStream, 1, { sessionId: session.id }), intruder);
    sendFrame(frame(theirStream, 1, { sessionId: theirs.id }), intruder);
    await waitFor(() => theirViewer.frames[0], 'its own frame');
    sendFrame(frame(streamId, 5));
    await waitFor(() => viewer.frames[0], 'the first session keeps working');
    await sleep(200);
    expect(viewer.seqs()).toEqual([5]);
    expect(decodeBrowserFrame(viewer.frames[0]!).meta.url).toBe('http://localhost:8080/challenges');
    expect(theirViewer.frames).toHaveLength(1);

    await theirViewer.close();
    await intruder.close();
    await api.request('POST', `/api/sessions/${theirs.id}/stop`);
  });

  it('starts a new stream when the runner comes back, and tells the viewers', async () => {
    await runner.connect([], ['browser']);
    const viewer = await open();
    const first = await acceptStream();
    await waitFor(() => viewer.ready[0], 'ready');
    sendFrame(frame(first, 1));
    await waitFor(() => viewer.frames[0], 'a frame');
    await runner.close();
    await sleep(200);
    // The viewer stays: the browser is still there when the runner returns.
    expect(viewer.closed).toBeNull();

    await runner.connect([], ['browser']);
    const second = await acceptStream();
    expect(second).not.toBe(first);
    await waitFor(() => viewer.ready[1], 'a second ready');
    expect(viewer.ready[1]).toEqual({ type: 'ready', sessionId: session.id, streamId: second });
    // The stream replaced is over: its frames are dropped.
    sendFrame(frame(first, 2));
    sendFrame(frame(second, 1));
    await waitFor(() => viewer.frames[1], 'a frame of the new stream');
    await sleep(200);
    expect(viewer.frames.map((bytes) => decodeBrowserFrame(bytes).meta.streamId)).toEqual([
      first,
      second,
    ]);
  });

  it('shows a first picture that overtook the answer of the runner, after ready', async () => {
    await runner.connect([], ['browser']);
    const viewer = await open();
    const start = await nextRequest('screencast_start');
    const streamId = start.request.op === 'screencast_start' ? start.request.streamId : '';
    // Frames skip the queue of the runner's messages: this one arrives first.
    sendFrame(frame(streamId, 1));
    await sleep(100);
    expect(viewer.frames).toEqual([]);
    reply(start);
    await waitFor(() => viewer.frames[0], 'the frame, once the stream is ready');
    expect(viewer.ready).toHaveLength(1);
    expect(viewer.seqs()).toEqual([1]);
  });

  it('closes the stream with session_closed when the session ends', async () => {
    await runner.connect([], ['browser']);
    const viewer = await open();
    await acceptStream();
    await waitFor(() => viewer.ready[0], 'ready');
    await api.request('POST', `/api/sessions/${session.id}/stop`);
    await runner.nextCommand('session.detach');
    await runner.emit(session.id, 2, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    await waitFor(() => viewer.closed ?? undefined, 'the viewer to be closed', 20_000);
    expect(viewer.error).toMatchObject({ type: 'error', code: 'session_closed' });
    const late = await open();
    await waitFor(() => late.closed ?? undefined, 'a late viewer to be refused');
    expect(late.error).toMatchObject({ code: 'session_closed' });
  });

  it('closes the stream when the login session ends', async () => {
    await runner.connect([], ['browser']);
    const visitor = new ApiClient(server.url);
    expect((await visitor.login()).status).toBe(200);
    const viewer = new Viewer(session.id, { cookie: visitor.cookieHeader });
    expect(await viewer.opened).toBe(true);
    const streamId = await acceptStream();
    await waitFor(() => viewer.ready[0], 'ready');
    expect((await visitor.request('POST', '/api/auth/logout')).status).toBeLessThan(300);
    await waitFor(() => viewer.closed ?? undefined, 'the viewer to be closed', 5000);
    expect(viewer.closed).toMatchObject({ code: 1008 });
    // It was the only viewer: the stream stops.
    expect((await nextRequest('screencast_stop')).request).toEqual({
      op: 'screencast_stop',
      streamId,
    });
    sendFrame(frame(streamId, 1));
    await sleep(200);
    expect(viewer.frames).toEqual([]);
  });
});
