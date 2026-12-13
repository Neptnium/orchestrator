// SEC-02: a runner cannot make the server hold an unbounded amount of
// inbound frames. While its ingest is slow, the server stops reading the
// runner's socket once the frames it holds reach a budget (per connection
// and across connections), so the rest waits on the runner's side; it reads
// again as the held frames are handled, and nothing is lost.
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  PROTOCOL_VERSION,
  RUNNER_WS_PATH,
  type ServerMessage,
  type SessionDetail,
  type SessionEvent,
} from '@app/protocol';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import {
  RUNNER_EPOCH_HEADERS,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const MiB = 1024 * 1024;
/** Bytes a test sends: far more than loopback socket buffers hold (about 10 MiB). */
const SENT_BYTES = 40 * MiB;
/** What must still wait on the runner's side when the server stops reading. */
const LEFT_WITH_RUNNER = 16 * MiB;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server of its own, with the inbound budget under test. */
async function stack(overrides: Record<string, string>) {
  const database = await createTestDatabase();
  const config = testConfig(database.url, overrides);
  const provider = new StubSandboxProvider();
  const server: RunningServer = await startTestServer(config, provider);
  cleanups.push(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  });
  const api = new ApiClient(server.url);
  await api.login();

  /** Creates a session whose sandbox started, with no runner connected. */
  async function created(name: string) {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name });
    await waitForSandboxStart(api, session.id);
    return { sessionId: session.id, sandboxId: session.sandboxId ?? '' };
  }

  /** Creates a session and connects a runner that attached it. */
  async function attached(name: string) {
    const { sessionId, sandboxId } = await created(name);
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => runner.close());
    await runner.connect();
    await runner.nextCommand('session.attach');
    return { sessionId, runner };
  }

  /**
   * Stalls every ingest of a session, the way a slow or busy database does:
   * another transaction holds the session row that each ingest locks first.
   */
  function stall(sessionId: string): Promise<() => Promise<void>> {
    return hold('select id from sessions where id = $1 for update', sessionId);
  }

  /** Locks rows in another transaction until the returned function is called. */
  async function hold(query: string, id: string): Promise<() => Promise<void>> {
    const blocker = new pg.Client({ connectionString: database.url });
    await blocker.connect();
    await blocker.query('begin');
    await blocker.query(query, [id]);
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      await blocker.query('rollback');
      await blocker.end();
    };
    cleanups.push(release);
    return release;
  }

  /**
   * Opens a runner socket with a sandbox's token, as whoever holds that token
   * can, and lets the test send its hello.
   */
  async function open(sandboxId: string) {
    const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
      headers: { ...RUNNER_EPOCH_HEADERS, authorization: `Bearer ${provider.tokenOf(sandboxId)}` },
    });
    cleanups.push(() => {
      socket.terminate();
      return Promise.resolve();
    });
    const received: ServerMessage[] = [];
    socket.on('message', (data: Buffer) => {
      received.push(JSON.parse(data.toString('utf8')) as ServerMessage);
    });
    socket.on('error', () => undefined);
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return {
      hello: () => {
        socket.send(
          JSON.stringify({
            type: 'hello',
            protocolVersion: PROTOCOL_VERSION,
            sandboxId,
            runnerVersion: 'test',
            sessions: [],
          }),
        );
      },
      welcomed: () => received.some((message) => message.type === 'welcome'),
    };
  }

  return { api, attached, created, hold, open, server, stall };
}

function delta(seq: number, text: string): SessionEvent {
  return {
    seq,
    ts: new Date().toISOString(),
    type: 'assistant.delta',
    payload: { turnId: 't-1', messageId: 'm-1', text },
  };
}

/**
 * Sends `count` frames of one event each, from `fromSeq`.
 *
 * @returns The last seq sent.
 */
function sendFrames(
  runner: FakeRunner,
  sessionId: string,
  fromSeq: number,
  count: number,
  bytes: number,
): number {
  const text = randomBytes((bytes * 3) / 4).toString('base64');
  for (let i = 0; i < count; i++) {
    runner.send({ type: 'events', sessionId, events: [delta(fromSeq + i, text)] });
  }
  return fromSeq + count - 1;
}

/**
 * Waits until the runner's write buffer stops shrinking: the server has read
 * all it is going to read for now.
 *
 * @returns The bytes still waiting on the runner's side.
 */
async function settled(runner: FakeRunner): Promise<number> {
  let last = -1;
  let since = Date.now();
  const deadline = Date.now() + 20_000;
  for (;;) {
    const buffered = runner.socket?.bufferedAmount ?? 0;
    if (buffered !== last) {
      last = buffered;
      since = Date.now();
    }
    if (buffered === 0 || Date.now() - since >= 1_500 || Date.now() > deadline) return buffered;
    await sleep(100);
  }
}

async function allAcked(runner: FakeRunner, sessionId: string, upToSeq: number): Promise<void> {
  await waitFor(
    () => ((runner.acked.get(sessionId) ?? 0) >= upToSeq ? true : undefined),
    `ack of seq ${String(upToSeq)}`,
    90_000,
  );
  // Paused, then resumed: the same connection, never closed with an error.
  expect(runner.socket?.readyState).toBe(WebSocket.OPEN);
  expect(runner.received.filter((message) => message.type === 'error')).toEqual([]);
}

/** One budget under test: the settings that make it the only one reached. */
interface Case {
  budget: string;
  env: Record<string, string>;
  frameBytes: number;
  /** Frames the first runner sends to spend the server-wide budget. */
  filler?: number;
}

describe('SEC-02: inbound runner frames are bounded while ingest is slow', () => {
  it.each<Case>([
    {
      budget: 'bytes per connection',
      env: { ORCH_RUNNER_INBOUND_CONNECTION_BYTES: String(2 * MiB) },
      frameBytes: MiB,
    },
    {
      budget: 'frames per connection',
      env: {
        ORCH_RUNNER_INBOUND_CONNECTION_BYTES: String(256 * MiB),
        ORCH_RUNNER_INBOUND_CONNECTION_FRAMES: '16',
      },
      frameBytes: 64 * 1024,
    },
  ])('the server stops reading a runner at its $budget budget', async ({ env, frameBytes }) => {
    const { attached, stall } = await stack(env);
    const { sessionId, runner } = await attached('ingress');
    const release = await stall(sessionId);
    runner.send({ type: 'events', sessionId, events: [delta(2, 'first')] });
    const last = sendFrames(runner, sessionId, 3, SENT_BYTES / frameBytes, frameBytes);

    expect(await settled(runner)).toBeGreaterThan(LEFT_WITH_RUNNER);
    expect(runner.acked.get(sessionId)).toBe(1);

    await release();
    await allAcked(runner, sessionId, last);
  });

  it.each<Case>([
    {
      budget: 'bytes',
      env: {
        ORCH_RUNNER_INBOUND_CONNECTION_BYTES: String(256 * MiB),
        ORCH_RUNNER_INBOUND_TOTAL_BYTES: String(2 * MiB),
      },
      frameBytes: MiB,
      filler: 4,
    },
    {
      budget: 'frames',
      env: {
        ORCH_RUNNER_INBOUND_CONNECTION_BYTES: String(256 * MiB),
        ORCH_RUNNER_INBOUND_CONNECTION_FRAMES: '100000',
        ORCH_RUNNER_INBOUND_TOTAL_FRAMES: '16',
      },
      frameBytes: 64 * 1024,
      filler: 24,
    },
  ])(
    'the server stops reading every runner while the server-wide $budget budget is spent',
    async ({ env, frameBytes, filler = 0 }) => {
      const { attached, stall } = await stack(env);
      const first = await attached('ingress-a');
      const second = await attached('ingress-b');
      const releaseFirst = await stall(first.sessionId);
      const releaseSecond = await stall(second.sessionId);

      // The first runner spends the server-wide budget on frames that wait.
      first.runner.send({ type: 'events', sessionId: first.sessionId, events: [delta(2, 'a')] });
      const lastFirst = sendFrames(first.runner, first.sessionId, 3, filler, frameBytes);
      await settled(first.runner);

      // The second one, far below its own budget, is not read either.
      second.runner.send({ type: 'events', sessionId: second.sessionId, events: [delta(2, 'b')] });
      const lastSecond = sendFrames(
        second.runner,
        second.sessionId,
        3,
        SENT_BYTES / frameBytes,
        frameBytes,
      );
      expect(await settled(second.runner)).toBeGreaterThan(LEFT_WITH_RUNNER);

      await releaseFirst();
      await releaseSecond();
      await allAcked(first.runner, first.sessionId, lastFirst);
      await allAcked(second.runner, second.sessionId, lastSecond);
    },
  );
});

describe('SEC-02: handshakes do not get around the inbound budget', () => {
  it('reads a replacement connection only once the writes it replaces are settled', async () => {
    const { attached, open, stall } = await stack({ ORCH_RUNNER_INBOUND_TOTAL_FRAMES: '8' });
    const bystander = await attached('bystander');
    const { sessionId, runner } = await attached('replaced');
    const release = await stall(sessionId);
    // An ingest of this sandbox waits on the lock.
    runner.send({ type: 'events', sessionId, events: [delta(2, 'stalled')] });
    await sleep(200);

    // Whoever holds the token replaces the connection again and again, and
    // each replacement says hello: a hello waits for that ingest.
    const replace = async () => {
      const socket = await open(runner.sandboxId);
      socket.hello();
      await sleep(100);
      return socket;
    };
    let replacement = await replace();
    for (let i = 1; i < 10; i++) replacement = await replace();

    // The handshakes hold nothing of the budget: another runner is still read.
    const last = sendFrames(bystander.runner, bystander.sessionId, 2, 20, 1024);
    await waitFor(
      () => ((bystander.runner.acked.get(bystander.sessionId) ?? 0) >= last ? true : undefined),
      'the other runner is read while the handshakes wait',
      10_000,
    );

    // Once the ingest settles, the current replacement is read and welcomed.
    expect(replacement.welcomed()).toBe(false);
    await release();
    await waitFor(() => (replacement.welcomed() ? true : undefined), 'welcome');
  });

  it('reads a runner with nothing waiting, a frame at a time, while the server-wide budget is spent', async () => {
    const { api, attached, created, open, stall } = await stack({
      ORCH_RUNNER_INBOUND_TOTAL_FRAMES: '4',
    });
    const busy = await attached('busy');
    const healthy = await attached('healthy');
    const fresh = await created('fresh');
    const release = await stall(busy.sessionId);
    const last = sendFrames(busy.runner, busy.sessionId, 2, 6, 1024);
    await sleep(500);

    // Another session stops: its runner's detach and last event are read in
    // time, so the stop loses nothing.
    await api.json('POST', `/api/sessions/${healthy.sessionId}/stop`);
    await healthy.runner.nextCommand('session.detach');
    await healthy.runner.emit(healthy.sessionId, 2, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    expect(healthy.runner.acked.get(healthy.sessionId)).toBe(2);
    await waitFor(async () => {
      const detail = await api.json<SessionDetail>('GET', `/api/sessions/${healthy.sessionId}`);
      return detail.status === 'stopped' ? true : undefined;
    }, 'stopped');
    const history = await api.json<{ events: { type: string }[] }>(
      'GET',
      `/api/sessions/${healthy.sessionId}/events`,
    );
    expect(history.events.map(({ type }) => type)).not.toContain('session.history_incomplete');

    // A new runner's handshake goes through as well.
    const socket = await open(fresh.sandboxId);
    socket.hello();
    await waitFor(() => (socket.welcomed() ? true : undefined), 'welcome');

    // The stalled runner was paused, and loses nothing either.
    await release();
    await allAcked(busy.runner, busy.sessionId, last);
  });

  it('reads a replacement only once the handlers of the connections it replaces are done', async () => {
    const { api, attached, hold, open, server } = await stack({});
    const { sessionId, runner } = await attached('blocked');
    // A command this runner cannot run: delivering it settles its row, which
    // another transaction holds, so the delivery waits (as a review prompt
    // waits on its locked run).
    const commands = server.app.get(CommandsService);
    const command = await commands.enqueue(server.app.get<Db>(DATABASE), runner.sandboxId, {
      kind: 'session.stop_task',
      sessionId,
      taskId: 'task-1',
    });
    const release = await hold(
      'select id from runner_commands where id = $1 for update',
      command.commandId,
    );
    commands.notify(runner.sandboxId);
    await sleep(200);

    // Whoever holds the token replaces the connection again and again. A
    // replacement's hello would deliver the same command and wait as well.
    const replacements: Awaited<ReturnType<typeof open>>[] = [];
    for (let i = 0; i < 12; i++) {
      const socket = await Promise.race([
        open(runner.sandboxId),
        sleep(3_000).then(() => undefined),
      ]);
      // Not even upgraded: the database pool is held by waiting handshakes.
      if (socket === undefined) break;
      socket.hello();
      replacements.push(socket);
      await sleep(100);
    }

    // The waiting handshakes hold no database connection: the server answers.
    const answered = await Promise.race([
      api.request('GET', '/api/sessions').then((response) => response.status),
      sleep(5_000).then(() => 'no answer'),
    ]);
    expect(answered).toBe(200);
    expect(replacements).toHaveLength(12);

    const last = replacements.at(-1);
    expect(last?.welcomed()).toBe(false);
    await release();
    await waitFor(() => (last?.welcomed() === true ? true : undefined), 'welcome');
  });
});
