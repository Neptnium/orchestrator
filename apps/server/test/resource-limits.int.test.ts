import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { SessionDetail, SessionEvent } from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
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
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url, {
    ORCH_RUNNER_CHUNK_MAX_BYTES: '4096',
    ORCH_BLOB_MAX_OBJECT_BYTES: '4096',
    ORCH_BLOB_MAX_SESSION_BYTES: '6000',
  });
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const runner of runners.splice(0)) await runner.close();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function attached() {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'limits' });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect();
  await runner.nextCommand('session.attach');
  return { sessionId: session.id, runner, sandboxId };
}

function output(size: number, seq = 2): Extract<SessionEvent, { type: 'tool.result' }> {
  return {
    type: 'tool.result',
    seq,
    ts: new Date().toISOString(),
    payload: {
      turnId: 't',
      toolCallId: 'c',
      status: 'completed',
      output: 'x'.repeat(size),
      truncated: false,
      blobKey: null,
    },
  };
}

it('F21: registers blob cleanup in the next sequential migration slot', async () => {
  const db = server.app.get<Db>(DATABASE);
  const { rows } = await sql<{
    name: string;
  }>`select name from kysely_migration order by name`.execute(db);
  const index = rows.findIndex(({ name }) => name.endsWith('-blob-deletions'));
  expect(index).toBeGreaterThan(0);
  const previous = Number.parseInt(rows[index - 1]!.name, 10);
  const next = String(previous + 1).padStart(4, '0');
  expect(rows[index]?.name).toBe(`${next}-blob-deletions`);
  expect(rows.filter(({ name }) => name.startsWith(`${next}-`))).toHaveLength(1);
});

it('F21: rejects a chunked event above the UTF-8 byte budget before ingest', async () => {
  const { sessionId, runner } = await attached();
  const event: SessionEvent = {
    type: 'assistant.delta',
    seq: 2,
    ts: new Date().toISOString(),
    payload: { turnId: 't', messageId: 'm', text: 'é'.repeat(2500) },
  };
  const text = JSON.stringify(event);
  const parts = [text.slice(0, 1500), text.slice(1500)];
  for (const [index, data] of parts.entries()) {
    runner.send({ type: 'event.chunk', seq: 2, sessionId, index, count: parts.length, data });
  }
  await waitFor(() => runner.received.find((m) => m.type === 'error' || m.type === 'ack'), 'reply');
  expect(runner.received).toContainEqual(
    expect.objectContaining({ type: 'error', code: 'protocol_error' }),
  );
  expect(await server.app.get(EventLogService).getEvent(sessionId, 2)).toBeNull();
});

it('F21: an oversized blob is acknowledged without interrupting sibling sessions', async () => {
  const { sessionId, sandboxId, runner } = await attached();
  const db = server.app.get<Db>(DATABASE);
  const { owner_id } = await db
    .selectFrom('sessions')
    .select('owner_id')
    .where('id', '=', sessionId)
    .executeTakeFirstOrThrow();
  const siblingId = randomUUID();
  await db
    .insertInto('sessions')
    .values({
      id: siblingId,
      owner_id,
      sandbox_id: sandboxId,
      name: 'sibling',
      driver: 'fake',
      status: 'ready',
      repo_url: null,
    })
    .execute();
  const event = output(4097);
  runner.send({ type: 'events', sessionId, events: [event] });
  runner.send({ type: 'events', sessionId: siblingId, events: [output(8, 1)] });
  await waitFor(
    () =>
      runner.acked.get(siblingId) === 1 || runner.received.some((m) => m.type === 'error')
        ? true
        : undefined,
    'runner acknowledgment or error',
  );
  expect(runner.received.filter((m) => m.type === 'error')).toEqual([]);
  expect(runner.acked.get(sessionId)).toBe(2);
  expect(runner.acked.get(siblingId)).toBe(1);

  const events = server.app.get(EventLogService);
  expect(await events.getEvent(sessionId, 2)).toEqual({
    ...event,
    payload: { ...event.payload, output: 'x'.repeat(1024), truncated: true },
  });
  expect(await events.ingestRunnerEvents(sandboxId, sessionId, [event])).toMatchObject({
    upToSeq: 2,
    conflictSeq: null,
    rejected: null,
  });
  const different = { ...event, payload: { ...event.payload, output: `${'x'.repeat(4096)}y` } };
  expect((await events.ingestRunnerEvents(sandboxId, sessionId, [different])).conflictSeq).toBe(2);
});

it('F21: keeps the inline preview when the session budget is full and commits later events', async () => {
  const { sessionId, sandboxId } = await attached();
  const events = server.app.get(EventLogService);
  expect((await events.ingestRunnerEvents(sandboxId, sessionId, [output(3500)])).upToSeq).toBe(2);
  const result = await events.ingestRunnerEvents(sandboxId, sessionId, [
    output(3000, 3),
    output(8, 4),
  ]);
  expect(result).toMatchObject({ upToSeq: 4, rejected: null });
  const offloaded = await events.getEvent(sessionId, 2);
  expect(offloaded).toMatchObject({ type: 'tool.result', payload: { truncated: true } });
  expect(offloaded?.type === 'tool.result' && offloaded.payload.blobKey).toMatch(/^sessions\//);
  expect(await events.getEvent(sessionId, 3)).toMatchObject({
    payload: { output: 'x'.repeat(1024), truncated: true, blobKey: null },
  });
  expect(await events.getEvent(sessionId, 4)).toMatchObject({ payload: { output: 'x'.repeat(8) } });
});

it('F21: cleans up rolled-back blobs without deleting the retry at the same sequence', async () => {
  const { sessionId, sandboxId } = await attached();
  const blobs = server.app.get<BlobStore>(BLOB_STORE);
  const put = vi.spyOn(blobs, 'put');
  const events = server.app.get(EventLogService);
  const event = output(3000);
  const result = await events.ingestRunnerEvents(
    sandboxId,
    sessionId,
    [event],
    () => put.mock.calls.length === 0,
  );
  expect(result.superseded).toBe(true);
  const [key] = put.mock.calls[0]!;
  expect((await events.ingestRunnerEvents(sandboxId, sessionId, [event])).upToSeq).toBe(2);
  await waitFor(
    async () => ((await blobs.get(key)) === null ? true : undefined),
    'rollback cleanup',
  );
  const response = await api.request('GET', `/api/sessions/${sessionId}/events/2/output`);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('x'.repeat(3000));
});

it('F21: retries a failed session blob deletion after restarting the server', async () => {
  const { sessionId, sandboxId } = await attached();
  const blobs = server.app.get<BlobStore>(BLOB_STORE);
  const put = vi.spyOn(blobs, 'put');
  const events = server.app.get(EventLogService);
  expect((await events.ingestRunnerEvents(sandboxId, sessionId, [output(3000)])).upToSeq).toBe(2);
  const [key] = put.mock.calls[0]!;
  const remove = vi.spyOn(blobs, 'deletePrefix').mockRejectedValue(new Error('temporary error'));
  await server.app
    .get<Db>(DATABASE)
    .updateTable('sessions')
    .set({ status: 'stopped' })
    .where('id', '=', sessionId)
    .execute();
  expect((await api.request('DELETE', `/api/sessions/${sessionId}`)).status).toBe(204);
  await waitFor(() => (remove.mock.calls.length > 0 ? true : undefined), 'first cleanup attempt');
  expect(await blobs.get(key)).not.toBeNull();
  await server.close();
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
  const restarted = server.app.get<BlobStore>(BLOB_STORE);
  await waitFor(
    async () => ((await restarted.get(key)) === null ? true : undefined),
    'cleanup retry',
  );
});
