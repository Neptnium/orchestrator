import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  SANDBOX_SUSPENDED_EXIT_CODE,
  SANDBOX_WAKE_ATTEMPT_ENV,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/config.js';
import {
  legacyEnvironmentNotices,
  NOT_VALID_MESSAGE,
  startUpRefusals,
} from '../src/config/legacy-environment.js';
import { DATABASE, type Db } from '../src/db/database.js';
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
let server: RunningServer;
let api: ApiClient;

async function start(mode: 'all' | 'none') {
  const config = testConfig(database.url, {
    ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN: mode,
    ORCH_MONITOR_INTERVAL_MS: '60000',
  });
  blobDirs.push(config.blob.dir);
  const instance = await startTestServer(config, provider);
  servers.push(instance);
  return instance;
}

async function connectApi() {
  api = new ApiClient(server.url);
  await api.login();
}

beforeAll(async () => {
  database = await createTestDatabase();
  server = await start('all');
  await connectApi();
});

afterAll(async () => {
  await Promise.all(runners.map((runner) => runner.close()));
  for (const instance of servers) await instance.close();
  await database.drop();
  await Promise.all(blobDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function sandbox(id: string) {
  return server.app
    .get<Db>(DATABASE)
    .selectFrom('sandboxes')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

async function createSession(name: string) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name, driver: 'fake' });
  await waitForSandboxStart(api, session.id);
  return { id: session.id, sandboxId: session.sandboxId! };
}

function runnerFor(sandboxId: string) {
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  return runner;
}

async function attached(name: string) {
  const session = await createSession(name);
  const runner = runnerFor(session.sandboxId);
  await runner.connect();
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  return session;
}

async function wake(session: { id: string; sandboxId: string }, text: string) {
  const { id, sandboxId } = session;
  const sleeping = await sandbox(sandboxId);
  expect(sleeping.status).toBe('sleeping');
  await api.json('POST', `/api/sessions/${id}/prompts`, { text });
  const service = server.app.get(SandboxesService);
  await service.monitorTick();
  await waitForSandboxStart(api, id);
  expect(provider.specs.get(sandboxId)?.existingVolumeRef).toBe(sleeping.volume_ref);
  const runner = runnerFor(sandboxId);
  await runner.connect([{ sessionId: id, lastSeq: 2 }]);
  const attemptId = provider.specs.get(sandboxId)?.env[SANDBOX_WAKE_ATTEMPT_ENV] ?? '';
  await runner.emit(id, 3, [
    { type: 'session.resume_result', payload: { attemptId, error: null } },
  ]);
  await service.monitorTick();
  expect((await runner.nextCommand('session.prompt')).text).toBe(text);
  expect((await sandbox(sandboxId)).status).toBe('running');
}

it('keeps runners with none and persists all suspensions before stopping compute with all', async () => {
  const first = await attached('first sandbox');
  const second = await createSession('sandbox still starting');
  const originalStop = provider.stop.bind(provider);
  const stop = vi.spyOn(provider, 'stop');
  try {
    const other = await start('none');
    await other.app.get(SandboxesService).suspendOnShutdown(new AbortController().signal);
    await other.close();
    expect(stop).not.toHaveBeenCalled();
    expect((await sandbox(first.sandboxId)).status).toBe('running');
    expect((await sandbox(second.sandboxId)).status).toBe('starting');

    let releaseStops: () => void;
    const bothStopping = new Promise<void>((resolve) => {
      releaseStops = resolve;
    });
    let stopping = 0;
    stop.mockImplementation(async (id) => {
      expect((await sandbox(id)).status).toBe('sleeping');
      if (++stopping === 2) releaseStops();
      await bothStopping;
      await originalStop(id);
    });
    await server.app.get(SandboxesService).suspendOnShutdown(AbortSignal.timeout(10_000));
    expect(stop).toHaveBeenCalledTimes(2);
    expect(provider.removed).toEqual(
      expect.arrayContaining([
        { sandboxId: first.sandboxId, removeVolume: false },
        { sandboxId: second.sandboxId, removeVolume: false },
      ]),
    );
    expect((await provider.inspect(first.sandboxId)).status).toBe('missing');
    expect((await provider.inspect(second.sandboxId)).status).toBe('missing');
    await server.close();
    server = await start('all');
    await connectApi();
    await wake(first, 'wake after restart');
    await waitForSandboxStart(api, second.id);
    const initialRunner = runnerFor(second.sandboxId);
    await initialRunner.connect();
    expect((await initialRunner.nextCommand('session.attach')).sessionId).toBe(second.id);
  } finally {
    stop.mockRestore();
  }
});

it('reconciles an independently suspended exit and wakes on the next prompt', async () => {
  const session = await attached('suspended outside the server');
  const { sandboxId } = session;
  provider.states.set(sandboxId, {
    ...(await provider.inspect(sandboxId)),
    status: 'exited',
    exitCode: SANDBOX_SUSPENDED_EXIT_CODE,
  });
  await server.app.get(SandboxesService).monitorTick();
  await wake(session, 'wake after external stop');
});

it('preserves sleeping across an interrupted provider stop and finishes cleanup on wake', async () => {
  const session = await attached('interrupted shutdown');
  const service = server.app.get(SandboxesService);
  const originalStop = provider.stop.bind(provider);
  const stop = vi
    .spyOn(provider, 'stop')
    .mockImplementation((id) =>
      id === session.sandboxId ? Promise.reject(new Error('stop interrupted')) : originalStop(id),
    );
  try {
    await service.suspendOnShutdown(AbortSignal.timeout(10_000));
    const sleeping = await sandbox(session.sandboxId);
    expect(sleeping.status).toBe('sleeping');
    expect(sleeping.provider_ref).not.toBeNull();
    expect((await provider.inspect(session.sandboxId)).status).toBe('running');

    let createdWhileStopping = false;
    stop.mockImplementation(async (id) => {
      if (id === session.sandboxId) {
        createdWhileStopping = await Promise.race([
          api
            .json('POST', '/api/sessions', { name: 'created during cleanup', driver: 'fake' })
            .then(() => true),
          sleep(3_000, false, { ref: false }),
        ]);
      }
      await originalStop(id);
    });
    await wake(session, 'wake after interrupted shutdown');
    expect(createdWhileStopping).toBe(true);
  } finally {
    stop.mockRestore();
  }
});

it.each([
  { exitCode: 1, volumeMissing: false, reason: 'container_exited' },
  { exitCode: SANDBOX_SUSPENDED_EXIT_CODE, volumeMissing: true, reason: 'volume_missing' },
])('records a crash for $reason', async ({ exitCode, volumeMissing, reason }) => {
  const { id, sandboxId } = await attached(reason);
  provider.states.set(sandboxId, {
    ...(await provider.inspect(sandboxId)),
    status: 'exited',
    exitCode,
    volumeMissing,
  });
  await server.app.get(SandboxesService).monitorTick();
  expect((await sandbox(sandboxId)).status).toBe('crashed');
  const event = await server.app
    .get<Db>(DATABASE)
    .selectFrom('session_events')
    .select('payload')
    .where('session_id', '=', id)
    .where('type', '=', 'session.crashed')
    .executeTakeFirstOrThrow();
  expect(event.payload).toMatchObject({ reason, exitCode });
});

it('defaults to suspension on Docker with a single server and disables it for replica deployments', () => {
  const env = { ORCH_DATABASE_URL: database.url };
  expect(loadConfig(env).sandbox).toMatchObject({
    suspendOnShutdown: 'all',
    runnerEnv: { ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '30' },
  });
  expect(
    loadConfig({ ...env, ORCH_EVENT_BUS: 'redis', ORCH_REDIS_URL: 'redis://redis' }).sandbox
      .suspendOnShutdown,
  ).toBe('none');
  expect(loadConfig({ ...env, ORCH_SANDBOX_PROVIDER: 'kubernetes' }).sandbox).toMatchObject({
    suspendOnShutdown: 'none',
    runnerEnv: { ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '0' },
  });
  expect(
    loadConfig({
      ...env,
      ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN: 'none',
      ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '0',
    }).sandbox,
  ).toMatchObject({
    suspendOnShutdown: 'none',
    runnerEnv: { ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '0' },
  });
  // The orphan stop delay is built in now (30 minutes with Docker, never on
  // Kubernetes): its variable left the environment. A value that is not
  // valid no longer stops the server: it is ignored, the built-in delay
  // applies, and the start says so with a warning that names the variable.
  const ignored = { ...env, ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '-1' };
  expect(loadConfig(ignored).sandbox.runnerEnv.ORCH_SANDBOX_ORPHAN_STOP_MINUTES).toBe('30');
  expect(legacyEnvironmentNotices(ignored)).toEqual([
    {
      level: 'warn',
      message: NOT_VALID_MESSAGE,
      fields: { variables: [{ variable: 'ORCH_SANDBOX_ORPHAN_STOP_MINUTES' }] },
    },
  ]);
  expect(startUpRefusals(ignored)).toEqual([]);
  // Whether a deliberate stop suspends the sandboxes stays a hosting
  // variable: a value that is not valid still stops the server.
  expect(() => loadConfig({ ...env, ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN: 'invalid' })).toThrow(
    /ORCH_SANDBOX_SUSPEND_ON_SHUTDOWN/,
  );
});

it('records all suspensions before starting more provider stops than the database pool can serve', async () => {
  const sessions = await Promise.all(
    Array.from({ length: 11 }, (_, index) => createSession(`parallel shutdown ${index}`)),
  );
  const originalStop = provider.stop.bind(provider);
  const stopping = new Set<string>();
  let releaseStops!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseStops = resolve;
  });
  const stop = vi.spyOn(provider, 'stop').mockImplementation(async (id) => {
    stopping.add(id);
    await blocked;
    await originalStop(id);
  });
  const suspension = server.app
    .get(SandboxesService)
    .suspendOnShutdown(AbortSignal.timeout(10_000));
  try {
    await waitFor(
      () => sessions.every(({ sandboxId }) => stopping.has(sandboxId)) || undefined,
      'every provider stop to start without a database connection',
      5_000,
    );
    const rows = await Promise.all(sessions.map(({ sandboxId }) => sandbox(sandboxId)));
    expect(rows.every((row) => row.status === 'sleeping' && row.provider_ref !== null)).toBe(true);
  } finally {
    releaseStops();
    await suspension;
    stop.mockRestore();
  }
});
