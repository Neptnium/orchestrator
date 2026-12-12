// SEC-02: a runner cannot make the server hold an unbounded amount of
// inbound frames. While its ingest is slow, the server stops reading the
// runner's socket once the frames it holds reach a budget (per connection
// and across connections), so the rest waits on the runner's side; it reads
// again as the held frames are handled, and nothing is lost.
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SessionDetail, SessionEvent } from '@app/protocol';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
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

  /** Creates a session and connects a runner that attached it. */
  async function attached(name: string) {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => runner.close());
    await runner.connect();
    await runner.nextCommand('session.attach');
    return { sessionId: session.id, runner };
  }

  /**
   * Stalls every ingest of a session, the way a slow or busy database does:
   * another transaction holds the session row that each ingest locks first.
   */
  async function stall(sessionId: string): Promise<() => Promise<void>> {
    const blocker = new pg.Client({ connectionString: database.url });
    await blocker.connect();
    await blocker.query('begin');
    await blocker.query('select id from sessions where id = $1 for update', [sessionId]);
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

  return { attached, stall };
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
