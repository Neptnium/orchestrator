import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { EventsPage, SessionDetail, SessionEvent } from '@app/protocol';
import { sql } from 'kysely';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import { CommandsService } from '../src/sessions/commands.service.js';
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
import {
  attach,
  createProject,
  createSession,
  READY,
  startSettingsServer,
  stopSettingsServer,
  waitForStatus,
} from './settings-harness.js';

it.each(['sole', 'shared', 'fatal', 'script'])('enforces the history limit (%s)', async (mode) => {
  const shared = mode === 'shared';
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
    const db = server.app.get<Db>(DATABASE);
    const siblingId = shared ? randomUUID() : null;
    if (siblingId !== null) {
      const { owner_id } = await db
        .selectFrom('sessions')
        .select('owner_id')
        .where('id', '=', session.id)
        .executeTakeFirstOrThrow();
      await db
        .insertInto('sessions')
        .values({
          id: siblingId,
          owner_id,
          sandbox_id: sandboxId,
          name: 'Sibling',
          driver: 'fake',
          repo_url: null,
          status: 'ready',
        })
        .execute();
    }
    const provisioningRemovals = provider.removed.length;
    if (!shared) {
      vi.spyOn(provider, 'remove').mockRejectedValueOnce(new Error('temporary removal failure'));
    }
    const body = {
      type: 'assistant.delta',
      payload: { turnId: 't', messageId: 'm', text: 'é'.repeat(250) },
    } as const;
    const first = await sender.emit(session.id, 2, [body]);
    sender.received.length = 0;
    sender.send({ type: 'events', sessionId: session.id, events: first });
    await waitFor(() => sender.received.find((frame) => frame.type === 'ack'), 'retry ack');

    sender.received.length = 0;
    const pending = await server.app.get(CommandsService).enqueue(db, sandboxId, {
      kind: 'session.cancel',
      sessionId: session.id,
    });
    const blobs = server.app.get<BlobStore>(BLOB_STORE);
    const put = vi.spyOn(blobs, 'put');
    const ts = new Date().toISOString();
    const accepted: SessionEvent =
      mode === 'fatal'
        ? {
            type: 'agent.error',
            seq: 3,
            ts,
            payload: { turnId: 't', message: 'Driver exited', code: 'driver_error', fatal: true },
          }
        : { ...body, seq: 3, ts };
    const position = { seq: 4, ts: accepted.ts };
    const output = { output: 'é'.repeat(700), truncated: false, blobKey: null };
    const rejected: SessionEvent =
      mode === 'script'
        ? {
            ...position,
            type: 'script.finished',
            payload: {
              ...output,
              runId: 'script',
              outcome: 'succeeded',
              exitCode: 0,
              durationMs: 1,
            },
          }
        : {
            ...position,
            type: 'tool.result',
            payload: { ...output, turnId: 't', toolCallId: 'tool', status: 'completed' },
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
    expect(history.events.slice(0, -1)).toEqual([...first, accepted]);
    const failure = history.events.at(-1);
    expect(failure).toMatchObject({
      seq: 4,
      type: 'session.failed',
      payload: { reason: 'protocol_error', message: 'Session history byte budget exceeded.' },
    });
    expect(Date.parse(failure?.ts ?? '')).not.toBeNaN();
    expect(await api.json<SessionDetail>('GET', path)).toMatchObject({
      status: 'failed',
      lastSeq: 4,
    });

    const command = await db
      .selectFrom('runner_commands')
      .select('status')
      .where('id', '=', pending.commandId)
      .executeTakeFirstOrThrow();
    expect(command.status).toBe('rejected');
    expect(put).toHaveBeenCalledOnce();
    const key = put.mock.calls[0]?.[0] ?? '';
    await waitFor(
      async () => ((await blobs.get(key)) === null ? true : undefined),
      'unused blob cleanup',
    );

    const { rows } = await sql<{ history_bytes: string; event_bytes: string }>`
      select sessions.history_bytes, sum(session_events.event_bytes)::text as event_bytes
      from sessions join session_events on session_events.session_id = sessions.id
      where sessions.id = ${session.id}
      group by sessions.id
    `.execute(db);
    expect(rows[0]?.history_bytes).toBe(rows[0]?.event_bytes);
    expect(Number(rows[0]?.history_bytes)).toBeGreaterThan(0);

    const sandboxes = server.app.get(SandboxesService);
    if (siblingId === null) {
      await waitFor(
        async () => ((await sandboxes.countActive()) === 0 ? true : undefined),
        'sandbox slot release',
        5000,
      );
      await waitFor(
        async () => ((await provider.inspect(sandboxId)).status === 'missing' ? true : undefined),
        'sandbox container removal',
        5000,
      );
      expect(provider.removed.slice(provisioningRemovals)).toEqual([
        { sandboxId, removeVolume: false },
      ]);
      await waitFor(
        () => (sender.socket?.readyState === WebSocket.CLOSED ? true : undefined),
        'unused sandbox runner socket close',
        5000,
      );
    } else {
      const jobs = server.app.get(JobsService);
      await waitFor(
        async () =>
          (await jobs.hasPending(db, 'sandbox.stop', `history-budget:${session.id}`))
            ? undefined
            : true,
        'sandbox stop job completion',
      );
      expect(await sandboxes.countActive()).toBe(1);
      expect((await provider.inspect(sandboxId)).status).toBe('running');
      sender.received.length = 0;
      sender.send({ type: 'events', sessionId: session.id, events: [{ ...accepted, seq: 5 }] });
      await waitFor(() => (sender.isClosed(session.id) ? true : undefined), 'closed session reply');
      await sender.emit(siblingId, 1, [body]);
    }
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

it('releases the only sandbox slot when cleanup exceeds the history budget', async () => {
  const test = await startSettingsServer({
    ORCH_MAX_SANDBOXES: '1',
    ORCH_SESSION_HISTORY_MAX_BYTES: '2048',
    ORCH_TOOL_OUTPUT_INLINE_BYTES: '4096',
  });
  try {
    const project = await createProject(test.api);
    await test.api.json('PATCH', `/api/projects/${project.id}`, {
      settings: { scripts: { cleanup: [{ command: 'true', timeLimitMinutes: 1 }] } },
    });
    const session = await createSession(test.api, { projectId: project.id });
    const { runner } = await attach(test, session, ['scripts']);
    await runner.emit(session.id, 2, READY);
    expect(await test.api.json('POST', `/api/sessions/${session.id}/stop`)).toMatchObject({
      status: 'ready',
    });
    await runner.nextCommand('session.detach');
    await waitFor(async () => {
      const { rows } = await sql`
        select id from pgboss.job
        where name = 'sandbox.stop' and singleton_key = ${`stop:${session.id}`}
          and state = 'active'
      `.execute(test.db);
      return rows[0];
    }, 'active cleanup stop job');

    runner.send({
      type: 'events',
      sessionId: session.id,
      events: [
        {
          type: 'script.finished',
          seq: 4,
          ts: new Date().toISOString(),
          payload: {
            runId: 'cleanup',
            outcome: 'succeeded',
            exitCode: 0,
            durationMs: 1,
            output: 'x'.repeat(3000),
            truncated: false,
            blobKey: null,
          },
        },
      ],
    });
    await waitForStatus(test.api, session.id, 'failed');
    const sandboxes = test.server.app.get(SandboxesService);
    await waitFor(
      async () => ((await sandboxes.countActive()) === 0 ? true : undefined),
      'failed cleanup sandbox slot release',
      5000,
    );
  } finally {
    await stopSettingsServer(test);
  }
});
