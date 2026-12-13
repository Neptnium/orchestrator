import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { SANDBOX_WAKE_ATTEMPT_ENV, type EventBody, type SessionDetail } from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { SandboxImageError } from '../src/sandbox/sandbox-provider.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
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
const runners: FakeRunner[] = [];
const servers: RunningServer[] = [];
const blobDirs: string[] = [];
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let api: ApiClient;

beforeAll(async () => {
  database = await createTestDatabase();
  for (let replica = 0; replica < 2; replica++) {
    const config = testConfig(database.url, {
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
      ORCH_MONITOR_INTERVAL_MS: '60000',
    });
    blobDirs.push(config.blob.dir);
    servers.push(await startTestServer(config, provider));
  }
  api = new ApiClient(servers[0]!.url);
  await api.login();
  db = servers[0]!.app.get<Db>(DATABASE);
});

afterAll(async () => {
  await Promise.all(runners.map((runner) => runner.close()));
  for (const server of servers) await server.close();
  await database.drop();
  await Promise.all(blobDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tickBoth() {
  await Promise.all(servers.map((server) => server.app.get(SandboxesService).monitorTick()));
}

async function age(id: string, sandboxId: string) {
  const past = sql<Date>`clock_timestamp() - interval '2 minutes'`;
  await db.updateTable('sessions').set({ updated_at: past }).where('id', '=', id).execute();
  await db
    .updateTable('sandboxes')
    .set({ idle_activity_at: past })
    .where('id', '=', sandboxId)
    .execute();
  await db
    .updateTable('runner_commands')
    .set({ created_at: past })
    .where('sandbox_id', '=', sandboxId)
    .execute();
}

function sandbox(id: string) {
  return db.selectFrom('sandboxes').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

async function attached(name: string) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const oldToken = provider.tokenOf(sandboxId);
  const runner = new FakeRunner(servers[0]!.url, sandboxId, oldToken);
  runners.push(runner);
  await runner.connect([], ['sandbox.sleep', 'command.receipts']);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  return { id: session.id, sandboxId, runner, oldToken };
}

it('uses an indexed sandbox and timestamp range to check recent command activity', async () => {
  await db.transaction().execute(async (tx) => {
    // A small fixture otherwise makes a sequential scan cheaper even with the index.
    await sql`set local enable_seqscan = off`.execute(tx);
    const plan = await sql<{ 'QUERY PLAN': string }>`
      explain (costs off) select 1 from runner_commands
      where sandbox_id = ${randomUUID()} and created_at > statement_timestamp() - interval '1 minute'
      limit 1
    `.execute(tx);
    expect(plan.rows.map((row) => row['QUERY PLAN']).join('\n')).toMatch(
      /runner_commands_idle_history_idx/,
    );
  });
});

it('sleeps after recovery interrupted a script while still waiting for a later script', async () => {
  const { id, sandboxId, runner } = await attached('idle after interrupted script');
  const started = {
    type: 'script.started',
    payload: {
      runId: 'old-script',
      origin: { kind: 'setup', stepIndex: 0, stepCount: 1 },
      title: 'Setup',
      command: 'true',
      timeLimitMinutes: 1,
    },
  } satisfies EventBody;
  await runner.emit(id, 3, [started]);
  await age(id, sandboxId);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('running');
  await runner.close();

  const replacement = new FakeRunner(servers[0]!.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(replacement);
  await replacement.connect([], ['sandbox.sleep', 'session.recovery'], [id]);
  const recovery = await replacement.nextCommand('session.attach');
  expect(recovery).toMatchObject({ recovery: true, nextSeq: 5 });
  await replacement.emit(id, recovery.nextSeq, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
    { ...started, payload: { ...started.payload, runId: 'new-script' } },
  ]);
  await age(id, sandboxId);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('running');

  await replacement.emit(id, 7, [
    {
      type: 'script.finished',
      payload: {
        runId: 'new-script',
        outcome: 'succeeded',
        exitCode: 0,
        durationMs: 1,
        output: '',
        truncated: false,
        blobKey: null,
      },
    },
  ]);
  await age(id, sandboxId);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('idle_stopping');
  await replacement.nextCommand('sandbox.sleep');
});

it('keeps an open turn awake, then sends one sleep command across replicas and queues racing input', async () => {
  const { id, sandboxId, runner, oldToken } = await attached('idle race');
  const volume = (await sandbox(sandboxId)).volume_ref;
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('running');

  await runner.emit(id, 3, [
    {
      type: 'turn.started',
      payload: { turnId: 'open-turn' },
    },
  ]);
  await age(id, sandboxId);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('running');
  await runner.emit(id, 4, [
    {
      type: 'turn.completed',
      payload: { turnId: 'open-turn', stopReason: 'end_turn', usage: null },
    },
  ]);
  await age(id, sandboxId);
  let sweep: Promise<void> | undefined;
  try {
    await db.transaction().execute(async (tx) => {
      await tx
        .selectFrom('sandboxes')
        .select('id')
        .where('id', '=', sandboxId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      let swept = false;
      sweep = tickBoth().then(() => {
        swept = true;
      });
      await waitFor(() => swept || undefined, 'both sweeps skip the locked sandbox', 2_000);
      expect((await sandbox(sandboxId)).status).toBe('running');
    });
  } finally {
    await sweep;
  }
  await tickBoth();

  expect((await sandbox(sandboxId)).status).toBe('idle_stopping');
  const command = await runner.nextCommand('sandbox.sleep');
  const intents = await db
    .selectFrom('runner_commands')
    .select('id')
    .where('sandbox_id', '=', sandboxId)
    .where('kind', '=', 'sandbox.sleep')
    .execute();
  expect(intents).toEqual([{ id: command.commandId }]);
  expect((await provider.inspect(sandboxId)).status).toBe('running');
  await api.json('POST', `/api/sessions/${id}/prompts`, { text: 'queued during sleep' });
  await runner.emit(id, 5, [
    { type: 'session.sleeping', payload: { commandId: command.commandId } },
  ]);
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'sleeping' || undefined,
    'sandbox asleep',
  );
  expect((await provider.inspect(sandboxId)).status).toBe('missing');

  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'new compute starting',
  );
  expect(provider.specs.get(sandboxId)?.existingVolumeRef).toBe(volume);
  expect(provider.tokenOf(sandboxId)).not.toBe(oldToken);
  const wrong = new FakeRunner(servers[1]!.url, sandboxId, oldToken);
  runners.push(wrong);
  await expect(wrong.connect()).rejects.toThrow('HTTP 401');

  const resumed = new FakeRunner(servers[1]!.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(resumed);
  await resumed.connect([{ sessionId: id, lastSeq: 5 }], ['sandbox.sleep', 'command.receipts']);
  expect((await sandbox(sandboxId)).status).toBe('starting');
  expect(resumed.received.filter((message) => message.type === 'command')).toEqual([]);

  const attemptId = provider.specs.get(sandboxId)?.env[SANDBOX_WAKE_ATTEMPT_ENV] ?? '';
  await resumed.emit(id, 6, [
    { type: 'session.resume_result', payload: { attemptId, error: null } },
  ]);
  await tickBoth();
  expect((await resumed.nextCommand('session.prompt')).text).toBe('queued during sleep');
  expect((await sandbox(sandboxId)).status).toBe('running');
  expect(
    runner.received.find(
      (message) => message.type === 'command' && message.command.kind === 'session.prompt',
    ),
  ).toBeUndefined();
  const prompts = await db
    .selectFrom('runner_commands')
    .select('id')
    .where('sandbox_id', '=', sandboxId)
    .where('kind', '=', 'session.prompt')
    .execute();
  expect(prompts).toHaveLength(1);
});

it('wakes on Files access and preserves the conversation and pending commands after a failed start', async () => {
  const { id, sandboxId, runner } = await attached('idle failure');
  await age(id, sandboxId);
  await tickBoth();
  const command = await runner.nextCommand('sandbox.sleep');
  await runner.emit(id, 3, [
    { type: 'session.sleeping', payload: { commandId: command.commandId } },
  ]);
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'sleeping' || undefined,
    'sandbox asleep',
  );

  expect((await api.request('GET', `/api/sessions/${id}/workspace/git`)).status).toBe(503);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('sleeping');

  provider.failCreateWith = new SandboxImageError('Retained workspace could not be mounted');
  try {
    expect((await api.request('GET', `/api/sessions/${id}/workspace/tree`)).status).toBe(503);
    await tickBoth();
    await waitFor(
      async () => (await sandbox(sandboxId)).status === 'wake_failed' || undefined,
      'wake failed',
    );
    const session = await api.json<SessionDetail>('GET', `/api/sessions/${id}`);
    expect(session.status).toBe('ready');
    expect(session.sandbox?.statusReason).toBe('Retained workspace could not be mounted');
    expect((await sandbox(sandboxId)).volume_ref).toBe(`stub-${sandboxId}-data`);
  } finally {
    provider.failCreateWith = null;
  }
  // An explicit new prompt retries the wake after stale compute has been removed.
  await api.json('POST', `/api/sessions/${id}/prompts`, { text: 'try again' });
  await tickBoth();
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'retry starting',
  );
});

it('allows recovery to attach a retained workspace during wake when the runner buffer is lost', async () => {
  const { id, sandboxId, runner } = await attached('idle recovery');
  await age(id, sandboxId);
  await tickBoth();
  const command = await runner.nextCommand('sandbox.sleep');
  await runner.emit(id, 3, [
    { type: 'session.sleeping', payload: { commandId: command.commandId } },
  ]);
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'sleeping' || undefined,
    'sandbox asleep',
  );
  expect((await api.request('GET', `/api/sessions/${id}/workspace/tree`)).status).toBe(503);
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'replacement starts',
  );

  const replacement = new FakeRunner(servers[0]!.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(replacement);
  await replacement.connect([], ['sandbox.sleep', 'session.recovery'], [id]);
  const recovery = await replacement.nextCommand('session.attach', 3_000);
  expect(recovery).toMatchObject({ recovery: true, nextSeq: 5 });
  expect((await sandbox(sandboxId)).status).toBe('starting');

  const attemptId = provider.specs.get(sandboxId)?.env[SANDBOX_WAKE_ATTEMPT_ENV] ?? '';
  await replacement.emit(id, recovery.nextSeq, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
    { type: 'session.resume_result', payload: { attemptId, error: null } },
  ]);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('running');
});
