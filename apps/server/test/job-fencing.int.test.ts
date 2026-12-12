import { rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SessionDetail } from '@app/protocol';
import { sql } from 'kysely';
import { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { DATABASE, type Db } from '../src/db/database.js';
import { JobsService, type JobName, type JobPayloads } from '../src/jobs/jobs.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let config: ReturnType<typeof testConfig>;
let boss: PgBoss;
let jobs: JobsService;
let sandboxes: SandboxesService;
let api: ApiClient;
const provider = new StubSandboxProvider();

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  // Claim real jobs explicitly and drive each monitor pass from the test.
  const worker = vi.spyOn(JobsService.prototype, 'work').mockResolvedValue();
  try {
    server = await startTestServer(config, provider);
  } finally {
    worker.mockRestore();
  }
  jobs = server.app.get(JobsService);
  sandboxes = server.app.get(SandboxesService);
  sandboxes.stop();
  boss = new PgBoss(database.url);
  await boss.start();
  api = new ApiClient(server.url);
  await api.login();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await boss.deleteAllJobs();
});

afterAll(async () => {
  await boss.stop();
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function createSession() {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'job fencing',
    driver: 'fake',
  });
  return { sessionId: session.id, sandboxId: session.sandboxId! };
}

async function claim<N extends JobName>(name: N, signal = new AbortController().signal) {
  const [job] = await boss.fetch<JobPayloads[N]>(name, { includeMetadata: true });
  if (job === undefined) throw new Error(`No job for ${name}`);
  return { ...job, signal };
}

function pauseNextCreate() {
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const create = provider.create.bind(provider);
  const spy = vi.spyOn(provider, 'create').mockImplementationOnce(async (spec) => {
    enter();
    await resumed;
    return create(spec);
  });
  return { entered, resume, spy };
}

it('F13: installs the index for looking up detach commands by session', async () => {
  const db = server.app.get<Db>(DATABASE);
  const { rows } = await sql<{ indexdef: string }>`
    select indexdef from pg_indexes
    where schemaname = current_schema()
      and tablename = 'runner_commands'
      and indexname = 'runner_commands_session_id_idx'
  `.execute(db);

  expect(rows).toHaveLength(1);
  expect(rows[0]?.indexdef).toMatch(/\(session_id\)$/);
});

it('F13: overlapping provision attempts cannot both create or replace the runner token', async () => {
  const { sandboxId } = await createSession();
  const first = await claim('sandbox.provision');
  await jobs.send('sandbox.provision', { sandboxId });
  const second = await claim('sandbox.provision');
  const { entered, resume, spy } = pauseNextCreate();

  const firstRun = sandboxes.provision(first.data, first);
  await entered;
  const secondRun = sandboxes.provision(second.data, second);
  try {
    // The second attempt has time to reach Docker while the first is paused.
    await Promise.race([secondRun, sleep(100)]);
  } finally {
    resume();
    await Promise.all([firstRun, secondRun]);
  }
  expect(spy).toHaveBeenCalledTimes(1);
  const auth = await sandboxes.authorizeRunner(
    {
      headers: { authorization: `Bearer ${provider.tokenOf(sandboxId)}` },
      socket: { remoteAddress: provider.runnerAddress } as Socket,
    },
    'events',
  );
  expect(auth.ok && auth.sandbox.id).toBe(sandboxId);
  // One attempt issued one token, at the sandbox's first generation.
  expect(
    await server.app
      .get<Db>(DATABASE)
      .selectFrom('runner_tokens')
      .select('generation')
      .where('sandbox_id', '=', sandboxId)
      .execute(),
  ).toEqual([{ generation: 1 }]);
});

it('S8: provisioning a sandbox again supersedes the token of its earlier container', async () => {
  const { sandboxId } = await createSession();
  const first = await claim('sandbox.provision');
  await sandboxes.provision(first.data, first);
  const earlier = provider.tokenOf(sandboxId);
  // A sandbox provisioned again on its volume (planned: restarting a crashed one).
  const db = server.app.get<Db>(DATABASE);
  await db
    .updateTable('sandboxes')
    .set({ status: 'provisioning' })
    .where('id', '=', sandboxId)
    .execute();
  await jobs.send('sandbox.provision', { sandboxId });
  const second = await claim('sandbox.provision');
  await sandboxes.provision(second.data, second);

  const current = provider.tokenOf(sandboxId);
  expect(current).not.toBe(earlier);
  expect((await sandboxes.find(sandboxId))?.generation).toBe(2);
  const as = (token: string) =>
    sandboxes.authorizeRunner(
      {
        headers: { authorization: `Bearer ${token}` },
        socket: { remoteAddress: provider.runnerAddress } as Socket,
      },
      'events',
    );
  expect(await as(earlier)).toEqual({ ok: false, code: 'token_superseded' });
  const auth = await as(current);
  expect(auth.ok && auth.grant.generation).toBe(2);
});

it('F13: an expired claim cannot start a container or commit its runner token', async () => {
  const { sandboxId } = await createSession();
  const controller = new AbortController();
  const job = await claim('sandbox.provision', controller.signal);
  const { entered, resume } = pauseNextCreate();
  const start = vi.spyOn(provider, 'start');
  const run = sandboxes.provision(job.data, job).catch(() => undefined);

  await entered;
  controller.abort();
  resume();
  await run;
  expect(start).not.toHaveBeenCalled();
  expect(await sandboxes.find(sandboxId)).toMatchObject({
    status: 'provisioning',
    generation: 0,
  });
  expect(
    await server.app
      .get<Db>(DATABASE)
      .selectFrom('runner_tokens')
      .select('token_hash')
      .where('sandbox_id', '=', sandboxId)
      .execute(),
  ).toEqual([]);
});

it('F13: a cancelled database claim is fenced before making any Docker call', async () => {
  const { sandboxId } = await createSession();
  const job = await claim('sandbox.provision');
  await boss.cancel(job.name, [job]);
  const remove = vi.spyOn(provider, 'remove');

  await sandboxes.provision(job.data, job).catch(() => undefined);

  expect(remove).not.toHaveBeenCalled();
  expect((await sandboxes.find(sandboxId))?.status).toBe('provisioning');
});

it('F13: the monitor finishes a pending stop after its queue retries are exhausted', async () => {
  const { sandboxId, sessionId } = await createSession();
  const provision = await claim('sandbox.provision');
  await sandboxes.provision(provision.data, provision);
  await boss.complete(provision.name, [provision]);
  await boss.updateQueue('sandbox.stop', { retryLimit: 0 });
  await api.json('POST', `/api/sessions/${sessionId}/stop`);
  const stop = await claim('sandbox.stop');
  vi.spyOn(provider, 'stop').mockRejectedValueOnce(new Error('Docker unavailable'));
  await expect(sandboxes.stopForSession(stop.data)).rejects.toThrow('Docker unavailable');
  await boss.fail(stop.name, [stop]);
  expect((await boss.findJobs(stop.name, { id: stop.id }))[0]?.state).toBe('failed');

  await sandboxes.monitorTick();
  await sandboxes.monitorTick();

  expect((await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`)).status).toBe(
    'stopped',
  );
  expect((await sandboxes.find(sandboxId))?.status).toBe('stopped');
  expect(provider.removed).toContainEqual({ sandboxId, removeVolume: false });
});

it('F13: the monitor fails a sandbox whose provisioning job has exhausted its retries', async () => {
  await boss.updateQueue('sandbox.provision', { retryLimit: 0 });
  try {
    const { sandboxId, sessionId } = await createSession();
    const job = await claim('sandbox.provision');
    await boss.fail(job.name, [job]);
    expect((await boss.findJobs(job.name, { id: job.id }))[0]?.state).toBe('failed');

    await sandboxes.monitorTick();

    expect((await sandboxes.find(sandboxId))?.status).toBe('failed');
    expect((await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`)).status).toBe(
      'failed',
    );
  } finally {
    await boss.updateQueue('sandbox.provision', { retryLimit: 3 });
  }
});

it('F13: the monitor retries failed container cleanup and preserves the volume', async () => {
  const { sandboxId } = await createSession();
  const job = await claim('sandbox.provision');
  await sandboxes.provision(job.data, job);
  await boss.complete(job.name, [job]);
  vi.spyOn(provider, 'remove').mockRejectedValueOnce(new Error('Docker unavailable'));

  expect(await sandboxes.fail(sandboxId, 'provision_failed', 'Provision failed')).toBe(true);
  expect(provider.states.has(sandboxId)).toBe(true);
  await sandboxes.monitorTick();

  expect((await sandboxes.find(sandboxId))?.status).toBe('failed');
  expect(provider.states.has(sandboxId)).toBe(false);
  expect(provider.removed.filter((entry) => entry.sandboxId === sandboxId)).toEqual([
    { sandboxId, removeVolume: false },
    { sandboxId, removeVolume: false },
  ]);
});
