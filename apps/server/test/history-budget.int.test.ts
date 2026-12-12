import { rm } from 'node:fs/promises';
import type { EventsPage, SessionDetail, SessionEvent } from '@app/protocol';
import { sql } from 'kysely';
import { expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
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

it('charges history once across batches and ends the session at its byte limit', async () => {
  const database = await createTestDatabase();
  const config = testConfig(database.url, { ORCH_SESSION_HISTORY_MAX_BYTES: '2048' });
  const provider = new StubSandboxProvider();
  const server = await startTestServer(config, provider);
  const api = new ApiClient(server.url);
  let runner: FakeRunner | undefined;
  try {
    await api.login();
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'Budget' });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const sender = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    runner = sender;
    await sender.connect();
    await sender.nextCommand('session.attach');
    const body = {
      type: 'assistant.delta',
      payload: { turnId: 't', messageId: 'm', text: 'é'.repeat(250) },
    } as const;
    const first = await sender.emit(session.id, 2, [body]);
    sender.received.length = 0;
    sender.send({ type: 'events', sessionId: session.id, events: first });
    await waitFor(() => sender.received.find((frame) => frame.type === 'ack'), 'retry ack');

    sender.received.length = 0;
    const accepted: SessionEvent = { ...body, seq: 3, ts: new Date().toISOString() };
    const rejected: SessionEvent = {
      ...accepted,
      seq: 4,
      payload: { ...body.payload, text: 'é'.repeat(450) },
    };
    sender.send({
      type: 'events',
      sessionId: session.id,
      events: [accepted, rejected, { ...accepted, seq: 5 }],
    });
    const reply = await waitFor(
      () => sender.received.find((frame) => frame.type === 'error' || frame.type === 'ack'),
      'reply to batch',
    );
    expect(reply).toMatchObject({ type: 'error', code: 'protocol_error' });
    await waitFor(() => (sender.isClosed(session.id) ? true : undefined), 'runner session close');

    const path = `/api/sessions/${session.id}`;
    const history = await api.json<EventsPage>('GET', `${path}/events?after=1`);
    expect(history.events).toEqual([
      ...first,
      accepted,
      {
        seq: 4,
        type: 'session.failed',
        ts: expect.any(String),
        payload: { reason: 'protocol_error', message: expect.stringMatching(/history.*budget/i) },
      },
    ]);
    expect(await api.json<SessionDetail>('GET', path)).toMatchObject({
      status: 'failed',
      lastSeq: 4,
    });

    const db = server.app.get<Db>(DATABASE);
    const { rows } = await sql<{ history_bytes: string; event_bytes: string }>`
      select sessions.history_bytes, sum(session_events.event_bytes)::text as event_bytes
      from sessions join session_events on session_events.session_id = sessions.id
      where sessions.id = ${session.id}
      group by sessions.id
    `.execute(db);
    expect(rows[0]?.history_bytes).toBe(rows[0]?.event_bytes);
    expect(Number(rows[0]?.history_bytes)).toBeGreaterThan(0);

    sender.received.length = 0;
    sender.send({ type: 'events', sessionId: session.id, events: [{ ...accepted, seq: 5 }] });
    await waitFor(() => (sender.isClosed(session.id) ? true : undefined), 'closed session reply');
    expect(await api.json<EventsPage>('GET', `${path}/events?after=4`)).toEqual({
      events: [],
      nextAfter: 4,
      hasMore: false,
    });
  } finally {
    await runner?.close();
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
  }
});
