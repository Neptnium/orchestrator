// F10: only the current runner connection of a sandbox may write events or
// acknowledge commands, and two different events at one seq are reported.
import { rm } from 'node:fs/promises';
import type { SessionDetail } from '@app/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let provider: StubSandboxProvider;
let api: ApiClient;
let config: ReturnType<typeof testConfig>;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function attached() {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'fencing' });
  const sandboxId = session.sandboxId ?? '';
  await waitFor(() => (provider.specs.has(sandboxId) ? true : undefined), 'provisioning');
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(() => runner.close());
  await runner.connect();
  await runner.nextCommand('session.attach');
  return { session, runner, sandboxId };
}

const events = (db: Db, sessionId: string) =>
  db
    .selectFrom('session_events')
    .select(['seq', 'type'])
    .where('session_id', '=', sessionId)
    .orderBy('seq')
    .execute();

describe('F10: superseded runner sockets are fenced', () => {
  it('a replaced socket can neither write queued events nor ack commands', async () => {
    const { session, runner: old, sandboxId } = await attached();
    const db = server.app.get<Db>(DATABASE);
    const { commandId } = await api.json<{ commandId: string }>(
      'POST',
      `/api/sessions/${session.id}/prompts`,
      { text: 'hello' },
    );
    await waitFor(
      () =>
        old.received.some((m) => m.type === 'command' && m.command.commandId === commandId)
          ? true
          : undefined,
      'prompt delivered',
    );

    // Hold the old socket's first ingest until the replacement is connected.
    const eventLog = server.app.get(EventLogService);
    const ingest = eventLog.ingestRunnerEvents.bind(eventLog);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    vi.spyOn(eventLog, 'ingestRunnerEvents').mockImplementation(async (...args) => {
      if (!held) {
        held = true;
        await gate;
      }
      return ingest(...args);
    });
    old.send({
      type: 'events',
      sessionId: session.id,
      events: [
        { seq: 2, type: 'turn.started', payload: { turnId: 'old' }, ts: new Date().toISOString() },
      ],
    });
    old.send({ type: 'command.ack', commandId });
    await waitFor(() => (held ? true : undefined), 'old ingest held');

    const replacement = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => replacement.close());
    await replacement.connect([{ sessionId: session.id, lastSeq: 1 }]);
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect((await events(db, session.id)).map((e) => e.seq)).toEqual([1]);
    const command = await db
      .selectFrom('runner_commands')
      .select('status')
      .where('id', '=', commandId)
      .executeTakeFirstOrThrow();
    expect(command.status).toBe('pending');
    expect(old.received.some((m) => m.type === 'ack')).toBe(false);

    // The current connection still works.
    await replacement.emit(session.id, 2, [{ type: 'turn.started', payload: { turnId: 'new' } }]);
    expect((await events(db, session.id)).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('reports two different events at the same seq instead of skipping one', async () => {
    const { session, runner } = await attached();
    await runner.emit(session.id, 2, [{ type: 'turn.started', payload: { turnId: 't1' } }]);
    // Same seq, other content (another writer, or a runner that lost its state).
    runner.send({
      type: 'events',
      sessionId: session.id,
      events: [
        {
          seq: 2,
          type: 'assistant.delta',
          payload: { turnId: 't1', messageId: 'm', text: 'diverged' },
          ts: new Date().toISOString(),
        },
      ],
    });
    await waitFor(() => (runner.socket?.readyState === 3 ? true : undefined), 'connection closed');
    expect(runner.received.some((m) => m.type === 'error' && m.code === 'seq_conflict')).toBe(true);
    const stored = await events(server.app.get<Db>(DATABASE), session.id);
    expect(stored).toEqual([
      { seq: 1, type: 'session.created' },
      { seq: 2, type: 'turn.started' },
    ]);
  });

  // The test server keeps 1,024 bytes of a tool output inline; the rest goes to a blob.
  const toolResult = (output: string) => ({
    type: 'tool.result' as const,
    payload: {
      turnId: 't1',
      toolCallId: 'c1',
      status: 'completed' as const,
      output,
      truncated: false,
      blobKey: null,
    },
  });

  it('reports a resend whose offloaded output differs after the inline copy', async () => {
    const { session, runner } = await attached();
    const [stored] = await runner.emit(session.id, 2, [toolResult('a'.repeat(3000))]);
    // Same seq, type, timestamp and inline prefix; different bytes in the blob part.
    runner.send({
      type: 'events',
      sessionId: session.id,
      events: [{ ...toolResult(`${'a'.repeat(2000)}${'b'.repeat(1000)}`), seq: 2, ts: stored!.ts }],
    });
    await waitFor(() => (runner.socket?.readyState === 3 ? true : undefined), 'connection closed');
    expect(runner.received.some((m) => m.type === 'error' && m.code === 'seq_conflict')).toBe(true);
  });

  it('accepts an identical resend of an offloaded output that starts with a BOM', async () => {
    const { session, runner } = await attached();
    const sent = await runner.emit(session.id, 2, [toolResult(`\uFEFF${'x'.repeat(3000)}`)]);
    runner.send({ type: 'events', sessionId: session.id, events: sent });
    await waitFor(
      () => (runner.received.filter((m) => m.type === 'ack').length >= 2 ? true : undefined),
      'second ack',
    );
    expect(runner.received.some((m) => m.type === 'error')).toBe(false);
    expect(runner.socket?.readyState).toBe(1);
  });

  it('still accepts an identical resend as a harmless duplicate', async () => {
    const { session, runner } = await attached();
    const sent = await runner.emit(session.id, 2, [
      { type: 'turn.started', payload: { turnId: 't1' } },
    ]);
    runner.send({ type: 'events', sessionId: session.id, events: sent });
    await waitFor(
      () => (runner.received.filter((m) => m.type === 'ack').length >= 2 ? true : undefined),
      'second ack',
    );
    expect(runner.socket?.readyState).toBe(1);
  });
});
