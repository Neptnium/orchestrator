// F02: blobs are written only for events that are accepted, never from a
// runner-supplied reference, and served only from their session's namespace.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { EventBody, SessionDetail, SessionEvent } from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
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

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let provider: StubSandboxProvider;
let api: ApiClient;
let other: ApiClient;
let config: ReturnType<typeof testConfig>;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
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

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function attached(client = api) {
  const session = await client.json<SessionDetail>('POST', '/api/sessions', { name: 'blobs' });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(() => runner.close());
  await runner.connect();
  await runner.nextCommand('session.attach');
  return { session, runner };
}

function output(text: string, blobKey: string | null = null): EventBody {
  return {
    type: 'tool.result',
    payload: {
      turnId: 't',
      toolCallId: 'c',
      status: 'completed',
      output: text,
      truncated: blobKey !== null,
      blobKey,
    },
  };
}

const fullOutput = async (client: ApiClient, sessionId: string, seq: number) => {
  const response = await client.request(
    'GET',
    `/api/sessions/${sessionId}/events/${String(seq)}/output`,
  );
  return { status: response.status, text: await response.text() };
};

describe('F02: blob integrity', () => {
  it("a runner cannot overwrite another session's blob with a rejected event", async () => {
    const victim = await attached();
    const attacker = await attached(other);
    const original = 'original '.repeat(400);
    await victim.runner.emit(victim.session.id, 2, [output(original)]);
    const event: SessionEvent = {
      ...output('replacement '.repeat(400)),
      seq: 2,
      ts: new Date().toISOString(),
    };
    const result = await server.app
      .get(EventLogService)
      .ingestRunnerEvents(attacker.runner.sandboxId, victim.session.id, [event]);
    expect(result.closedReason).toBe('unknown session');
    expect((await fullOutput(api, victim.session.id, 2)).text).toBe(original);
  });

  it('refuses a blob reference supplied by a runner', async () => {
    const victim = await attached();
    const attacker = await attached(other);
    const secret = 'private output '.repeat(200);
    await victim.runner.emit(victim.session.id, 2, [output(secret)]);
    attacker.runner.send({
      type: 'events',
      sessionId: attacker.session.id,
      events: [
        {
          ...output('', `sessions/${victim.session.id}/events/2/output.txt`),
          seq: 2,
          ts: new Date().toISOString(),
        },
      ],
    });
    await waitFor(
      () => (attacker.runner.socket?.readyState === 3 ? true : undefined),
      'socket closed',
    );
    expect(
      attacker.runner.received.some((m) => m.type === 'error' && m.code === 'protocol_error'),
    ).toBe(true);
    const leaked = await fullOutput(other, attacker.session.id, 2);
    expect(leaked.status).toBe(404);
    expect(leaked.text).not.toContain('private output');
  });

  it('a resend cannot change the blob of a committed event', async () => {
    const { session, runner } = await attached();
    await runner.emit(session.id, 2, [output('first '.repeat(400))]);
    await runner.emit(session.id, 2, [output('second '.repeat(400))]);
    expect((await fullOutput(api, session.id, 2)).text.startsWith('first')).toBe(true);
  });

  it.each([
    {
      type: 'artifact.created',
      payload: {
        artifact: {
          id: randomUUID(),
          name: 'result.txt',
          mediaType: 'text/plain',
          size: 12,
          sha256: 'a'.repeat(64),
        },
        turnId: null,
        toolCallId: null,
      },
    },
    {
      type: 'script.finished',
      payload: {
        runId: 'run',
        outcome: 'succeeded',
        exitCode: 0,
        durationMs: 1,
        output: '',
        truncated: true,
        blobKey: 'unverified-output.txt',
      },
    },
  ] satisfies EventBody[])(
    'rejects the whole batch for an unverified $type reference',
    async (body) => {
      const { session, runner } = await attached();
      const ts = new Date().toISOString();
      runner.send({
        type: 'events',
        sessionId: session.id,
        events: [
          { ...output('valid output'), seq: 2, ts },
          { ...body, seq: 3, ts },
        ],
      });

      const reply = await waitFor(
        () =>
          runner.received.find((m) => m.type === 'error' || (m.type === 'ack' && m.upToSeq >= 2)),
        'event batch response',
      );
      expect(reply).toMatchObject({ type: 'error', code: 'protocol_error' });
      const rows = await server.app
        .get<Db>(DATABASE)
        .selectFrom('session_events')
        .select('seq')
        .where('session_id', '=', session.id)
        .where('seq', '>=', 2)
        .execute();
      expect(rows).toEqual([]);
    },
  );

  it('serves a blob only from the namespace of the event’s session', async () => {
    const owner = await attached();
    const secret = 'namespace secret '.repeat(200);
    await owner.runner.emit(owner.session.id, 2, [output(secret)]);
    // A row that references another session's blob (data written before this fix).
    const { session } = await attached();
    await server.app
      .get<Db>(DATABASE)
      .insertInto('session_events')
      .values({
        session_id: session.id,
        seq: 2,
        type: 'tool.result',
        payload: JSON.stringify(
          output('x', `sessions/${owner.session.id}/events/2/output.txt`).payload,
        ),
        created_at: new Date().toISOString(),
      })
      .execute();
    const served = await fullOutput(api, session.id, 2);
    expect(served.status).toBe(404);
    expect(served.text).not.toContain('namespace secret');
  });
});
