import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  RUNNER_WS_PATH,
  SANDBOX_WAKE_SESSION_ENV,
  SHARED_SANDBOX_CAPABILITY,
  SANDBOX_WAKE_ATTEMPT_ENV,
  type CreateSessionRequest,
  type EventBody,
  type Me,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  AGENT_CREDENTIAL_PROVIDER,
  type AgentCredentialProvider,
} from '../src/agent-credentials/agent-credential-provider.js';
import { DATABASE, type Db } from '../src/db/database.js';
import {
  SandboxImageError,
  SandboxImageIncompatibleError,
} from '../src/sandbox/sandbox-provider.js';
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
import { createProject as createSettingsProject } from './settings-harness.js';

const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];
const servers: RunningServer[] = [];
const blobDirs: string[] = [];
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let api: ApiClient;

beforeAll(async () => {
  database = await createTestDatabase();
  const agentHostToken = randomUUID();
  for (let replica = 0; replica < 2; replica++) {
    const config = testConfig(database.url, {
      ORCH_MAX_SESSIONS_PER_SANDBOX: '2',
      ORCH_AGENT_HOST_TOKEN: agentHostToken,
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

async function attached(name: string, choice: Partial<CreateSessionRequest> = {}) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name, ...choice });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const oldToken = provider.tokenOf(sandboxId);
  const runner = new FakeRunner(servers[0]!.url, sandboxId, oldToken);
  runners.push(runner);
  await runner.connect(
    [],
    ['sandbox.sleep', 'command.receipts', SHARED_SANDBOX_CAPABILITY, 'agent_host'],
  );
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: session.driver, runnerVersion: 'test' },
    },
  ]);
  return { id: session.id, sandboxId, runner, oldToken };
}

async function asleep(name: string, choice?: Partial<CreateSessionRequest>) {
  const session = await attached(name, choice);
  const { id, sandboxId, runner } = session;
  await age(id, sandboxId);
  await tickBoth();
  const command = await runner.nextCommand('sandbox.sleep');
  await runner.emit(id, 3, [
    { type: 'session.sleeping', payload: { commandId: command.commandId } },
  ]);
  await tickBoth();
  const sleeping = await waitFor(async () => {
    const row = await sandbox(sandboxId);
    return row.status === 'sleeping' ? row : undefined;
  }, 'sandbox asleep');
  return { ...session, sleeping };
}

it('frees a sleeping slot and only wakes after fresh capacity becomes available', async () => {
  const path = '/api/settings/policy-defaults';
  await api.json('PUT', path, { sandboxConcurrency: { perUser: 1 } });
  try {
    const { id, sandboxId } = await asleep('sleep while capped');
    const active = await api.json<SessionDetail>('POST', '/api/sessions', {
      name: 'occupy freed slot',
    });
    const filesPath = `/api/sessions/${id}/workspace/tree`;
    await api.request('GET', filesPath);
    await tickBoth();
    const denied = await sandbox(sandboxId);
    expect(denied.status).toBe('wake_failed');
    expect(denied.status_reason).toMatch(/member concurrent sandbox quota.*limit 1/);

    expect((await api.request('POST', `/api/sessions/${active.id}/stop`)).ok).toBe(true);
    await waitFor(
      async () => (await sandbox(active.sandboxId!)).status === 'stopped' || undefined,
      'capacity freed',
    );
    await api.request('GET', filesPath);
    await tickBoth();
    expect((await sandbox(sandboxId)).status).toMatch(/^(waking|starting)$/);
    expect((await api.request('POST', `/api/sessions/${id}/stop`)).ok).toBe(true);
    await waitFor(
      async () => (await sandbox(sandboxId)).status === 'stopped' || undefined,
      'woken sandbox stopped',
    );
  } finally {
    await api.json('PUT', path, {});
  }
});

it('wakes on the retained workspace without remounting a revoked organization login', async () => {
  const me = await api.json<Me>('GET', '/api/auth/me');
  const organizationId = me.currentOrganization?.id ?? '';
  const policy = `/api/organizations/${organizationId}/agent-accounts/policy`;
  const accountId = randomUUID();
  await api.json('PUT', policy, { allowSandboxSharing: true });
  await db
    .insertInto('agent_accounts')
    .values({
      id: accountId,
      organization_id: organizationId,
      available_to_all: true,
      agent: 'codex',
      kind: 'cli_login',
      label: 'Shared sign-in fixture',
      signed_in: true,
      key_id: null,
      sealed: null,
      hint: null,
    })
    .execute();
  const { id, sandboxId, sleeping } = await asleep('revoked login', {
    driver: 'codex',
    accountId,
  });
  expect(sleeping.agent_home_account_id).toBe(accountId);

  await api.json('PUT', policy, { allowSandboxSharing: false });
  await api.json('POST', `/api/sessions/${id}/prompts`, { text: 'wake up' });
  await tickBoth();
  await waitForSandboxStart(api, id);
  expect(provider.specs.get(sandboxId)).toMatchObject({ existingVolumeRef: sleeping.volume_ref });
  expect(provider.specs.get(sandboxId)?.agentHome).toBeUndefined();
  expect((await sandbox(sandboxId)).agent_home_account_id).toBeNull();
  const credentials = servers[0]!.app.get<AgentCredentialProvider>(AGENT_CREDENTIAL_PROVIDER);
  await expect(credentials.credentialFor({ sessionId: id, driver: 'codex' })).rejects.toThrow(
    'no longer available',
  );
});

it.each([
  { recorded: 'in_sandbox', updated: 'agent_host', expected: 'starting' },
  { recorded: 'agent_host', updated: 'in_sandbox', expected: 'wake_failed' },
])(
  'checks the recorded $recorded mode on wake after the project switches to $updated',
  async ({ recorded, updated, expected }) => {
    const project = await createSettingsProject(api);
    const projectPath = `/api/projects/${project.id}`;
    const policyPath = `/api/organizations/${project.organizationId}/policies`;
    await api.json('PATCH', projectPath, { settings: { agentExecutionMode: recorded } });
    const { id, sandboxId } = await asleep('execution mode policy on wake', {
      projectId: project.id,
    });
    await api.json('PATCH', projectPath, { settings: { agentExecutionMode: updated } });
    await api.json('PUT', policyPath, { allowedAgentExecutionModes: ['in_sandbox'] });
    try {
      expect((await api.request('GET', `/api/sessions/${id}/workspace/tree`)).status).toBe(503);
      await tickBoth();
      const outcome = await waitFor(async () => {
        const row = await sandbox(sandboxId);
        return row.status === 'starting' || row.status === 'wake_failed' ? row : undefined;
      }, 'wake policy result');
      expect(outcome.status).toBe(expected);
      if (expected === 'wake_failed') {
        expect(outcome.status_reason).toBe(
          'Agent execution mode agent_host is outside the organization policy allowlist.',
        );
      }
    } finally {
      await api.json('PUT', policyPath, {});
    }
  },
);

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

it('never puts a session to sleep before it is ready, however long its startup takes', async () => {
  // e2e idleSandboxFlow (6 s idle timeout): a session still cloning or
  // fetching its credential is `provisioning`, which no idle deadline counts.
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'idle during startup',
  });
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(servers[0]!.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([], ['sandbox.sleep', 'command.receipts', 'agent_host']);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    { type: 'workspace.cloning', payload: { repoUrl: 'https://git.example.com/slow.git' } },
  ]);

  await age(session.id, sandboxId);
  await tickBoth();
  await tickBoth();
  const sleeps = () =>
    db
      .selectFrom('runner_commands')
      .select('id')
      .where('sandbox_id', '=', sandboxId)
      .where(sql<string>`command->>'kind'`, '=', 'sandbox.sleep')
      .execute();
  expect(await sleeps()).toEqual([]);
  expect((await sandbox(sandboxId)).status).toBe('running');
  expect(
    (
      await db
        .selectFrom('sessions')
        .select('status')
        .where('id', '=', session.id)
        .executeTakeFirstOrThrow()
    ).status,
  ).toBe('provisioning');

  // Ready at last: idle time starts from there, not from the session's creation.
  await runner.emit(session.id, 3, [
    {
      type: 'session.ready',
      payload: { workdir: '/data/workspace', driver: session.driver, runnerVersion: 'test' },
    },
  ]);
  await tickBoth();
  expect(await sleeps()).toEqual([]);
  expect((await sandbox(sandboxId)).status).toBe('running');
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
  const { id, sandboxId } = await asleep('idle failure');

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

it('checks the image and fails a refused replacement without ending the waking session', async () => {
  const { id, sandboxId, sleeping } = await asleep('incompatible wake image');
  const path = `/api/sessions/${id}`;
  const message = `The sandbox image ${sleeping.image} is incompatible with this server`;
  provider.imageRefusals.set(sleeping.image, new SandboxImageIncompatibleError(message));
  try {
    await api.json('POST', `${path}/prompts`, { text: 'wake with a stale image' });
    await tickBoth();
    const refused = await waitFor(async () => {
      const row = await sandbox(sandboxId);
      return row.status === 'wake_failed' ? row : undefined;
    }, 'image preflight refused wake');
    expect(refused.status_reason).toBe(message);
    expect((await provider.inspect(sandboxId)).status).toBe('missing');
    expect(refused.volume_ref).toBe(sleeping.volume_ref);
  } finally {
    provider.imageRefusals.delete(sleeping.image);
  }

  await api.json('POST', `${path}/prompts`, { text: 'retry with a replacement runner' });
  await tickBoth();
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'replacement starts',
  );
  expect(provider.specs.get(sandboxId)?.existingVolumeRef).toBe(sleeping.volume_ref);

  const socket = new WebSocket(`${servers[1]!.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
    headers: { authorization: `Bearer ${provider.tokenOf(sandboxId)}` },
  });
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('open', () => {
        reject(new Error('The wake runner without an epoch was admitted'));
      });
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
    });
    expect(status).toBe(401);
  } finally {
    socket.terminate();
  }
  const detail = await api.json<SessionDetail>('GET', path);
  expect(detail.status).toBe('ready');
  expect(detail.sandbox?.status).toBe('wake_failed');
  expect(detail.sandbox?.statusReason).toContain(message);
  expect(detail.sandbox?.statusReason).toContain('Rebuild');
  expect((await sandbox(sandboxId)).volume_ref).toBe(sleeping.volume_ref);
  const pending = await db
    .selectFrom('runner_commands')
    .select('id')
    .where('sandbox_id', '=', sandboxId)
    .where('kind', '=', 'session.prompt')
    .where('status', '=', 'pending')
    .execute();
  expect(pending).toHaveLength(2);
});

it('fails a wake promptly when a replacement runner cannot attach the retained workspace', async () => {
  const { id, sandboxId, sleeping } = await asleep('unsupported wake recovery');
  const path = `/api/sessions/${id}`;
  expect((await api.request('GET', `${path}/workspace/tree`)).status).toBe(503);
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'replacement starts',
  );
  const token = provider.tokenOf(sandboxId);
  const recovering = new FakeRunner(servers[0]!.url, sandboxId, token);
  runners.push(recovering);
  await recovering.connect([], ['sandbox.sleep', 'session.recovery'], [id]);
  // Leave the recovery attach queued for the next connection.
  await waitFor(
    () =>
      recovering.received.find(
        (frame) => frame.type === 'command' && frame.command.kind === 'session.attach',
      ),
    'pending recovery attach',
  );
  await recovering.close();

  const unsupported = new FakeRunner(servers[1]!.url, sandboxId, token);
  runners.push(unsupported);
  await unsupported.connect([], ['sandbox.sleep']);
  const failed = await waitFor(
    async () => {
      const row = await sandbox(sandboxId);
      return row.status === 'wake_failed' ? row : undefined;
    },
    'unsupported wake attach refused',
    3_000,
  );
  expect(failed.status_reason).toContain('The runner does not support session recovery');
  expect(failed.volume_ref).toBe(sleeping.volume_ref);
  const detail = await api.json<SessionDetail>('GET', path);
  expect(detail.status).toBe('provisioning');
  expect(detail.sandbox?.status).toBe('wake_failed');

  expect((await api.request('GET', `${path}/workspace/tree`)).status).toBe(503);
  await tickBoth();
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'recovery retries after the refused wake',
  );
  expect(provider.tokenOf(sandboxId)).not.toBe(token);
  expect(provider.specs.get(sandboxId)?.existingVolumeRef).toBe(sleeping.volume_ref);
});

it('allows recovery to attach a retained workspace during wake when the runner buffer is lost', async () => {
  const { id, sandboxId } = await asleep('idle recovery');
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

async function createProject(name: string): Promise<string> {
  const { id } = await api.json<{ id: string }>('POST', '/api/projects', {
    name,
    repoUrl: 'https://example.com/team/shared.git',
    defaultBranch: 'main',
  });
  return id;
}

const ready = {
  type: 'session.ready',
  payload: { workdir: '/data/workspace/test', driver: 'fake', runnerVersion: 'test' },
} satisfies EventBody;

it('serializes competing joins across servers, then stops one session without stopping the others', async () => {
  const projectId = await createProject('shared running');
  const first = await attached('shared primary', { projectId });
  const remote = new ApiClient(servers[1]!.url);
  await remote.login();
  const projectElsewhere = await createProject('another project');
  const body = {
    name: 'shared worker',
    projectId,
    shareSandboxWithSessionId: first.id,
    parentSessionId: first.id,
  };
  expect(
    (await api.request('POST', '/api/sessions', { ...body, projectId: projectElsewhere })).status,
  ).toBe(404);

  const { joining } = await db.transaction().execute(async (tx) => {
    await tx
      .selectFrom('sandboxes')
      .select('id')
      .where('id', '=', first.sandboxId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const joining = remote.request('POST', '/api/sessions', body);
    await waitFor(async () => {
      await sql`select pg_stat_clear_snapshot()`.execute(tx);
      const { rows } = await sql<{ waiting: boolean }>`
        select exists (
          select 1 from pg_stat_activity
          where pg_backend_pid() = any(pg_blocking_pids(pid))
            and query like '%"sandboxes"%"owner_id"%'
        ) as waiting
      `.execute(tx);
      return rows[0]?.waiting || undefined;
    }, 'join waiting for the sandbox lock');
    // A stop must still be able to acquire the parent/session lock.
    await tx
      .selectFrom('sessions')
      .select('id')
      .where('id', '=', first.id)
      .forUpdate()
      .noWait()
      .executeTakeFirstOrThrow();
    return { joining };
  });
  const replies = await Promise.all([joining, api.request('POST', '/api/sessions', body)]);
  expect(replies.map(({ status }) => status).sort()).toEqual([201, 429]);
  const second = (await replies.find(({ status }) => status === 201)!.json()) as SessionDetail;
  expect(second.sandboxId).toBe(first.sandboxId);
  expect(second.sandboxSharing?.sessions.map(({ id }) => id)).toEqual([first.id, second.id]);
  expect(await first.runner.nextCommand('session.attach')).toMatchObject({
    sessionId: second.id,
    sharedWorkspace: true,
  });
  await first.runner.emit(second.id, 2, [ready]);

  const handoff = await api.request('POST', `/api/sessions/${first.id}/handoff/continuation`);
  expect(handoff.status).toBe(409);
  await remote.json('POST', `/api/sessions/${first.id}/stop`);
  expect((await api.request('POST', '/api/sessions', body)).status).toBe(409);
  expect(await first.runner.nextCommand('session.detach')).toMatchObject({ sessionId: first.id });
  await first.runner.emit(first.id, 3, [
    {
      type: 'session.detached',
      payload: { reason: 'stop_requested' },
    },
  ]);
  await waitFor(
    () => first.runner.isClosed(first.id) || undefined,
    'only the stopped runtime closed',
  );
  expect((await sandbox(first.sandboxId)).status).toBe('running');
  await remote.json('POST', `/api/sessions/${second.id}/prompts`, { text: 'still connected' });
  expect(await first.runner.nextCommand('session.prompt')).toMatchObject({ sessionId: second.id });

  expect((await api.request('DELETE', `/api/sessions/${first.id}`)).status).toBe(204);
  const next = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'shared primary',
    projectId,
    shareSandboxWithSessionId: second.id,
  });
  expect(next.sandboxId).toBe(first.sandboxId);
  expect(next.branch).toBe('orch/shared-primary-2/root');
});

it('joins a sleeping sandbox, then requires all members to quiesce and only the addressed member to resume', async () => {
  const projectId = await createProject('shared sleeping');
  const first = await asleep('sleeping primary', { projectId });
  const second = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'wake to join',
    projectId,
    shareSandboxWithSessionId: first.id,
  });
  expect(second.sandboxId).toBe(first.sandboxId);
  await tickBoth();
  const sandboxId = first.sandboxId;
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'shared attach wakes compute',
  );
  const spec = provider.specs.get(sandboxId)!;
  expect(spec.env[SANDBOX_WAKE_SESSION_ENV]).toBe(second.id);
  expect(spec.existingVolumeRef).toBe(first.sleeping.volume_ref);
  const runner = new FakeRunner(servers[1]!.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  const capabilities = ['sandbox.sleep', SHARED_SANDBOX_CAPABILITY];
  await runner.connect([{ sessionId: first.id, lastSeq: 3 }], capabilities);
  expect(await runner.nextCommand('session.attach')).toMatchObject({ sessionId: second.id });
  await runner.emit(second.id, 2, [
    ready,
    {
      type: 'session.resume_result',
      payload: { attemptId: spec.env[SANDBOX_WAKE_ATTEMPT_ENV]!, error: null },
    },
  ]);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('running');

  await runner.emit(second.id, 4, [{ type: 'turn.started', payload: { turnId: 'active' } }]);
  await age(first.id, sandboxId);
  await age(second.id, sandboxId);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('running');
  await runner.emit(second.id, 5, [
    {
      type: 'turn.completed',
      payload: { turnId: 'active', stopReason: 'end_turn', usage: null },
    },
  ]);
  await age(second.id, sandboxId);
  await tickBoth();
  const sleep = await runner.nextCommand('sandbox.sleep');
  expect(sleep.sessionIds?.toSorted()).toEqual([first.id, second.id].toSorted());
  const sleeping = { type: 'session.sleeping', payload: { commandId: sleep.commandId } } as const;
  await runner.emit(second.id, 6, [sleeping]);
  await tickBoth();
  expect((await sandbox(sandboxId)).status).toBe('idle_stopping');
  await runner.emit(first.id, 4, [sleeping]);
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'sleeping' || undefined,
    'all sessions slept',
  );

  await api.json('POST', `/api/sessions/${second.id}/prompts`, { text: 'wake this worker' });
  await tickBoth();
  await waitFor(
    async () => (await sandbox(sandboxId)).status === 'starting' || undefined,
    'shared prompt wakes compute',
  );
  const waking = provider.specs.get(sandboxId)!;
  expect(waking.env[SANDBOX_WAKE_SESSION_ENV]).toBe(second.id);
  const resumed = new FakeRunner(servers[0]!.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(resumed);
  await resumed.connect(
    [
      { sessionId: first.id, lastSeq: 4 },
      { sessionId: second.id, lastSeq: 6 },
    ],
    capabilities,
  );
  await resumed.emit(second.id, 7, [
    {
      type: 'session.resume_result',
      payload: { attemptId: waking.env[SANDBOX_WAKE_ATTEMPT_ENV]!, error: null },
    },
  ]);
  await tickBoth();
  expect(await resumed.nextCommand('session.prompt')).toMatchObject({ sessionId: second.id });

  // One provider failure ends both live conversations independently.
  await provider.stop(sandboxId);
  await tickBoth();
  for (const id of [first.id, second.id]) {
    expect(await api.json<SessionDetail>('GET', `/api/sessions/${id}`)).toMatchObject({
      status: 'crashed',
    });
  }
});

it.each(['codex', 'claude-code'] as const)(
  'requires the selected %s CLI sign-in mount before sharing a sandbox',
  async (driver) => {
    const projectId = await createProject(`sharing with a ${driver} CLI sign-in`);
    const unmounted = await attached('unmounted primary', { projectId, driver: 'codex' });
    expect((await sandbox(unmounted.sandboxId)).agent_home_account_id).toBeNull();

    const { id: ownerId } = await api.json<{ id: string }>('GET', '/api/auth/me');
    const accountId = randomUUID();
    await db
      .insertInto('agent_accounts')
      .values({
        id: accountId,
        user_id: ownerId,
        agent: driver,
        kind: 'cli_login',
        label: 'Fixture sign-in',
        signed_in: true,
        sealed: null,
        key_id: null,
        hint: null,
      })
      .execute();
    try {
      // A same-driver default change and an explicit choice on another driver
      // both need the mount in the sandbox the join targets.
      if (driver === 'codex') {
        await db
          .insertInto('agent_account_defaults')
          .values({ user_id: ownerId, agent: driver, account_id: accountId })
          .execute();
      }
      const choice = { projectId, driver, ...(driver === 'codex' ? {} : { accountId }) };
      const guest = { name: 'shared worker', ...choice };
      const refused = await api.request('POST', '/api/sessions', {
        ...guest,
        shareSandboxWithSessionId: unmounted.id,
      });
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain('credential mount');

      const mounted = await attached('mounted primary', choice);
      expect((await sandbox(mounted.sandboxId)).agent_home_account_id).toBe(accountId);
      const accepted = await api.json<SessionDetail>('POST', '/api/sessions', {
        ...guest,
        shareSandboxWithSessionId: mounted.id,
      });
      expect(accepted.sandboxId).toBe(mounted.sandboxId);
      expect(
        await db
          .selectFrom('agent_account_deliveries')
          .select('account_id')
          .where('session_id', '=', accepted.id)
          .executeTakeFirst(),
      ).toEqual({ account_id: accountId });
    } finally {
      await db.deleteFrom('agent_accounts').where('id', '=', accountId).execute();
    }
  },
);
