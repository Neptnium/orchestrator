import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AGENT_CREDENTIAL_KEY_ENV,
  SHARED_SANDBOX_CAPABILITY,
  runnerResourcesPath,
  type AgentAccount,
  type EventsPage,
  type SessionDetail,
  type SessionEvent,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AgentCredentialsService } from '../src/agent-credentials/agent-credentials.service.js';
import { ModelGatewayTokensService } from '../src/model-gateway/model-gateway-tokens.service.js';
import { AgentHostMailbox } from '../src/runner-gateway/agent-host-mailbox.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeModelApi } from './fake-model-api.js';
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
import { createProject } from './settings-harness.js';

const provider = new StubSandboxProvider();
const token = randomBytes(32).toString('hex');
const servers: RunningServer[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
let api: ApiClient;
let db: Db;
let scratch: string;
let upstream: FakeModelApi;

beforeAll(async () => {
  const database = await createTestDatabase();
  cleanups.push(database.drop);
  scratch = await mkdtemp('/tmp/orch-host-test-');
  cleanups.push(() => rm(scratch, { recursive: true, force: true }));
  await promisify(execFile)(process.execPath, ['bundle.mjs'], {
    cwd: fileURLToPath(new URL('../../runner/', import.meta.url)),
    env: { ...process.env, ORCH_BUNDLE_OUTDIR: scratch },
  });
  await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { build } from 'esbuild-wasm';
      await build({
        entryPoints: ['test/fixtures/hosted-claude.ts'],
        outfile: process.argv[1],
        platform: 'node', bundle: true, format: 'esm', conditions: ['@app/source'],
        external: ['bufferutil', 'utf-8-validate'],
        banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      });
    `,
      join(scratch, 'scripted-claude.mjs'),
    ],
    { cwd: fileURLToPath(new URL('../../runner/', import.meta.url)) },
  );
  const environmentKey = randomBytes(32).toString('base64');
  const providerKey = `test-${randomBytes(24).toString('hex')}`;
  upstream = await FakeModelApi.start({ anthropic: providerKey, openai: 'unused' });
  cleanups.push(() => upstream.close());
  for (let replica = 0; replica < 2; replica++) {
    const config = testConfig(database.url, {
      ORCH_AGENT_HOST_TOKEN: token,
      ORCH_AGENT_HOST_EXPERIMENTAL_CLAUDE: 'true',
      ANTHROPIC_API_KEY: providerKey,
      ORCH_MODEL_GATEWAY_ANTHROPIC_URL: upstream.url,
      ORCH_AGENT_EXECUTION_MODE: 'agent_host',
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
      ORCH_MONITOR_INTERVAL_MS: '60000',
      ORCH_ENVIRONMENT_KEY: environmentKey,
      ORCH_RUNNER_TLS_MODE: 'compatibility',
      ORCH_RUNNER_TLS_PORT: '0',
      ORCH_RUNNER_SERVER_URL: 'wss://127.0.0.1:3443',
    });
    cleanups.push(() => rm(config.blob.dir, { recursive: true, force: true }));
    const server = await startTestServer(config, provider);
    servers.push(server);
    cleanups.push(() => server.close());
  }
  db = servers[0]!.app.get<Db>(DATABASE);
  const ca = await db.selectFrom('runner_ca').select('certificate').executeTakeFirstOrThrow();
  await writeFile(join(scratch, 'runner-ca.pem'), ca.certificate);
  api = new ApiClient(servers[0]!.url);
  await api.login();
});

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function startProcess(
  env: NodeJS.ProcessEnv,
  logs?: (line: string) => void,
  args = [join(scratch, 'runner.mjs')],
) {
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ORCH_LOG_LEVEL: 'error', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const done = once(child, 'close');
  void done.catch(() => undefined);
  const stdout = createInterface({ input: child.stdout });
  if (logs !== undefined) stdout.on('line', logs);
  const stop = async () => {
    child.kill('SIGTERM');
    await done;
    stdout.close();
  };
  cleanups.push(stop);
  return { stop };
}

function startScriptedClaudeHost() {
  const env = {
    ORCH_AGENT_HOST_URL: servers[1]!.runnerTlsUrl!.replace('https:', 'wss:'),
    ORCH_AGENT_HOST_TOKEN: token,
    NODE_EXTRA_CA_CERTS: join(scratch, 'runner-ca.pem'),
  };
  return startProcess(env, undefined, [join(scratch, 'scripted-claude.mjs'), 'host']).stop;
}

function startHost(listRoundTripMs: number[] = []) {
  const { stop } = startProcess(
    {
      ORCH_AGENT_HOST_ROLE: 'host',
      ORCH_AGENT_HOST_URL: servers[1]!.runnerTlsUrl!.replace('https:', 'wss:'),
      ORCH_AGENT_HOST_TOKEN: token,
      ORCH_AGENT_HOST_CONCURRENCY: '1',
      NODE_EXTRA_CA_CERTS: join(scratch, 'runner-ca.pem'),
      ORCH_LOG_LEVEL: 'debug',
    },
    (line) => {
      const record = JSON.parse(line) as { msg: string; kind?: string; durationMs?: number };
      if (
        record.msg === 'Hosted tool round trip' &&
        record.kind === 'list' &&
        record.durationMs !== undefined
      ) {
        listRoundTripMs.push(record.durationMs);
      }
    },
  );
  return stop;
}

function startSandbox(sandboxId: string, dir: string) {
  const env = provider.specs.get(sandboxId)!.env;
  return startProcess({
    ...env,
    ORCH_SERVER_URL: servers[0]!.runnerTlsUrl!,
    ORCH_DATA_DIR: dir,
  });
}

async function event<T extends SessionEvent['type']>(
  sessionId: string,
  type: T,
  after = 0,
  timeout = 20_000,
) {
  return waitFor(
    async () => {
      const page = await api.json<EventsPage>(
        'GET',
        `/api/sessions/${sessionId}/events?after=${after}`,
      );
      return page.events.find(
        (entry): entry is Extract<SessionEvent, { type: T }> => entry.type === type,
      );
    },
    type,
    timeout,
  );
}

function sandbox(sandboxId: string) {
  return db
    .selectFrom('sandboxes')
    .selectAll()
    .where('id', '=', sandboxId)
    .executeTakeFirstOrThrow();
}

async function attached(name: string, driver: 'fake' | 'claude-code' = 'fake', accountId?: string) {
  const result = await api.json<SessionDetail>('POST', '/api/sessions', {
    name,
    driver,
    accountId,
  });
  const sandboxId = result.sandboxId!;
  await waitForSandboxStart(api, result.id);
  const dir = await mkdtemp(join(scratch, 'sandbox-'));
  const runner = startSandbox(sandboxId, dir);
  const ready = await event(result.id, 'session.ready');
  return { id: result.id, sandboxId, dir, runner, ready };
}

async function prompt(id: string, text: string) {
  await api.json('POST', `/api/sessions/${id}/prompts`, { text });
}

async function approve(id: string, requestId: string) {
  await api.json('POST', `/api/sessions/${id}/permissions/${requestId}`, { decision: 'allow' });
}

async function tick() {
  await Promise.all(servers.map((server) => server.app.get(SandboxesService).monitorTick()));
}

it('keeps hosted shared sandboxes subject to hardening, resources and capacity limits', async () => {
  const project = await createProject(api);
  const projectPath = `/api/projects/${project.id}`;
  const policyPath = `/api/organizations/${project.organizationId}/policies`;
  const instancePolicyPath = '/api/settings/policy-defaults';
  const limits = { cpus: 0.75, memoryBytes: 1024 ** 3 };
  await api.json('PATCH', projectPath, { settings: { sandboxResources: { default: limits } } });
  await api.json('PUT', policyPath, { requireHardenedSandbox: true });
  await api.json('PUT', instancePolicyPath, { sandboxConcurrency: { perUser: 1 } });
  try {
    const body = { name: 'Hosted shared sandbox', projectId: project.id, driver: 'fake' };
    const source = await api.json<SessionDetail>('POST', '/api/sessions', body);
    const sandboxId = source.sandboxId!;
    await waitForSandboxStart(api, source.id);
    const spec = provider.specs.get(sandboxId)!;
    expect(spec).toMatchObject({ profile: 'hardened', resources: limits });
    expect(spec.env[AGENT_CREDENTIAL_KEY_ENV]).toBeUndefined();
    expect(spec.agentHome).toBeUndefined();

    const runnerToken = provider.tokenOf(sandboxId);
    const runner = new FakeRunner(servers[0]!.url, sandboxId, runnerToken);
    cleanups.push(() => runner.close());
    await runner.connect([], [SHARED_SANDBOX_CAPABILITY, 'agent_host']);
    expect(await runner.nextCommand('session.attach')).toMatchObject({
      sessionId: source.id,
      agentExecutionMode: 'agent_host',
    });
    await runner.emit(source.id, 2, [
      {
        type: 'session.ready',
        payload: { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'test' },
      },
    ]);
    await event(source.id, 'session.ready');

    const userCapped = await api.request('POST', '/api/sessions', body);
    expect(userCapped.status).toBe(429);
    expect(await userCapped.json()).toMatchObject({ code: 'quota_exhausted', scope: 'member' });
    const join = { ...body, name: 'Hosted sibling', shareSandboxWithSessionId: source.id };
    const sibling = await api.json<SessionDetail>('POST', '/api/sessions', join);
    expect(sibling.sandboxId).toBe(sandboxId);
    expect(await runner.nextCommand('session.attach')).toMatchObject({
      sessionId: sibling.id,
      agentExecutionMode: 'agent_host',
      sharedWorkspace: true,
    });

    const resources = await fetch(servers[0]!.url + runnerResourcesPath(source.id), {
      headers: { authorization: `Bearer ${runnerToken}` },
    });
    expect(resources.status).toBe(200);
    expect(await resources.json()).toMatchObject({ limits });

    await api.json('PUT', instancePolicyPath, { sandboxConcurrency: { perProject: 1 } });
    const projectCapped = await api.request('POST', '/api/sessions', body);
    expect(projectCapped.status).toBe(429);
    expect(await projectCapped.json()).toMatchObject({ code: 'quota_exhausted', scope: 'project' });
    await api.json('PATCH', projectPath, { settings: { agentExecutionMode: 'in_sandbox' } });
    const mixed = await api.request('POST', '/api/sessions', join);
    expect(mixed.status).toBe(409);
    expect(await mixed.text()).toContain('different agent execution mode');
  } finally {
    await api.json('PUT', instancePolicyPath, {});
    await api.json('PUT', policyPath, {});
  }
});

it('routes workspace tools across two gateway replicas', async () => {
  const hostedListMs: number[] = [];
  const closeHost = startHost(hostedListMs);
  const { id, sandboxId, ready } = await attached('Hosted tools');
  const grants = await db
    .selectFrom('runner_tokens')
    .select('scopes')
    .where('sandbox_id', '=', sandboxId)
    .execute();
  expect(grants[0]?.scopes).toEqual(['events', 'git', 'agent_host']);
  expect((await sandbox(sandboxId)).agent_credential_key).toBeNull();

  const started = performance.now();
  await readdir(ready.payload.workdir);
  const directListMs = performance.now() - started;

  await prompt(id, '[fake:host-files]');
  const permission = await event(id, 'permission.requested', ready.seq);
  await approve(id, permission.payload.requestId);
  const completed = await event(id, 'turn.completed', permission.seq);
  expect(completed.payload.stopReason).toBe('end_turn');
  expect(hostedListMs).toHaveLength(1);
  process.stdout.write(
    `Hosted list tool: ${hostedListMs[0]!.toFixed(1)} ms round trip, ${directListMs.toFixed(1)} ms direct directory listing\n`,
  );
  expect(await readFile(join(ready.payload.workdir, 'fake-host-tool.txt'), 'utf8')).toBe(
    'Written by the sandbox runner',
  );
  const records = await api.json<{ events: SessionEvent[] }>(
    'GET',
    `/api/sessions/${id}/events?after=${ready.seq}`,
  );
  expect(
    records.events.flatMap((entry) => (entry.type === 'tool.call' ? [entry.payload.name] : [])),
  ).toEqual(['list', 'write', 'read', 'search']);
  await closeHost();
});

const drivers = ['fake', 'claude-code'] as const;

it.each(drivers)(
  'wakes hosted %s and starts the next process with its checkpoint',
  async (driver) => {
    const claude = driver === 'claude-code';
    const closeHost = claude ? startScriptedClaudeHost() : startHost();
    const { id, sandboxId, dir, runner, ready } = await attached('Hosted idle wake', driver);
    const modelRequests = upstream.requests.length;
    await prompt(id, claude ? 'inspect the workspace' : '[fake:remember] preserved through wake');
    const remembered = await event(id, 'turn.completed', ready.seq);
    expect(remembered.payload.stopReason).toBe('end_turn');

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
    await tick();
    await event(id, 'session.sleeping', remembered.seq);
    await tick();
    await waitFor(
      async () => ((await sandbox(sandboxId)).status === 'sleeping' ? true : undefined),
      'sleeping sandbox',
    );
    await runner.stop();

    await prompt(id, claude ? 'inspect the workspace again' : '[fake:recall]');
    await tick();
    await waitForSandboxStart(api, id);
    startSandbox(sandboxId, dir);
    const resumedAgent = await event(id, 'session.resume_result', remembered.seq);
    expect(resumedAgent.payload.error).toBeNull();
    await tick();
    const recalled = await event(id, 'assistant.delta', resumedAgent.seq);
    expect(recalled.payload.text).toBe(
      claude ? 'Claude recalled the prior turn.' : 'preserved through wake',
    );
    const resumed = await event(id, 'turn.completed', recalled.seq);
    expect(resumed.payload.stopReason).toBe('end_turn');
    expect(upstream.requests).toHaveLength(modelRequests + (claude ? 2 : 0));
    await closeHost();
  },
);

it.each(drivers)(
  'fails the hosted %s turn when its host disappears and admits a replacement',
  async (driver) => {
    const start = driver === 'claude-code' ? startScriptedClaudeHost : startHost;
    const closeHost = start();
    const { id, ready } = await attached('Host failure', driver);
    await prompt(id, 'wait for approval');
    const permission = await event(id, 'permission.requested', ready.seq);
    await closeHost();
    const failed = await event(id, 'turn.completed', permission.seq);
    expect(failed.payload.stopReason).toBe('error');

    const closeReplacement = start();
    await prompt(id, 'wait for approval');
    const pending = await event(id, 'permission.requested', failed.seq);
    await approve(id, pending.payload.requestId);
    expect((await event(id, 'turn.completed', pending.seq)).payload.stopReason).toBe('end_turn');
    await closeReplacement();
  },
);

it.each(drivers)('fences the %s host lease when its sandbox disappears', async (driver) => {
  const closeHost = driver === 'claude-code' ? startScriptedClaudeHost() : startHost();
  const { id, sandboxId, runner, ready } = await attached('Sandbox failure', driver);
  await prompt(id, 'wait for approval');
  const permission = await event(id, 'permission.requested', ready.seq);
  await provider.stop(sandboxId);
  await runner.stop();
  await tick();
  await event(id, 'session.crashed', permission.seq);

  const other = await attached('Turn after sandbox loss', driver);
  await prompt(other.id, 'wait for approval');
  const pending = await event(other.id, 'permission.requested', other.ready.seq);
  await approve(other.id, pending.payload.requestId);
  expect((await event(other.id, 'turn.completed', pending.seq)).payload.stopReason).toBe(
    'end_turn',
  );
  await closeHost();
});

it('keeps a queued turn alive while the only host slot is busy', async () => {
  const closeHost = startHost();
  try {
    const active = await attached('Active hosted turn');
    const queued = await attached('Queued hosted turn');
    await prompt(active.id, 'wait for approval');
    const firstPermission = await event(active.id, 'permission.requested', active.ready.seq);
    // This turn already has a host. Its original enqueue time no longer limits it.
    await db
      .updateTable('agent_host_turns')
      .set({ queued_at: sql<Date>`clock_timestamp() - interval '36 minutes'` })
      .where('session_id', '=', active.id)
      .where('host_id', 'is not', null)
      .returning('turn_id')
      .executeTakeFirstOrThrow();
    await prompt(queued.id, 'wait for the busy host');
    const queuedTurn = () =>
      db
        .selectFrom('agent_host_turns')
        .select(['expires_at', 'host_id'])
        .where('session_id', '=', queued.id)
        .executeTakeFirst();
    expect((await waitFor(queuedTurn, 'queued hosted turn')).host_id).toBeNull();
    const deadline = await db
      .updateTable('agent_host_turns')
      .set({ expires_at: sql<Date>`clock_timestamp() + interval '2 seconds'` })
      .where('session_id', '=', queued.id)
      .returning('expires_at')
      .executeTakeFirstOrThrow();
    await waitFor(
      async () => {
        const current = await queuedTurn();
        return current && current.expires_at > deadline.expires_at ? current : undefined;
      },
      'queued turn heartbeat',
      4000,
    );
    await waitFor(() => Date.now() >= deadline.expires_at.getTime() || undefined, 'old deadline');
    expect((await queuedTurn())?.host_id).toBeNull();
    await approve(active.id, firstPermission.payload.requestId);
    expect((await event(active.id, 'turn.completed', firstPermission.seq)).payload.stopReason).toBe(
      'end_turn',
    );
    const nextPermission = await event(queued.id, 'permission.requested', queued.ready.seq);
    await approve(queued.id, nextPermission.payload.requestId);
    expect((await event(queued.id, 'turn.completed', nextPermission.seq)).payload.stopReason).toBe(
      'end_turn',
    );
  } finally {
    await closeHost();
  }
});

it('expires a hosted Claude turn that no enabled host accepts', async () => {
  const closeHost = startHost(); // This host accepts fake turns only.
  try {
    const { id, ready } = await attached('Unclaimed hosted Claude turn', 'claude-code');
    await prompt(id, 'Wait for an eligible host');
    const mailbox = () =>
      db
        .selectFrom('agent_host_turns')
        .select('host_id')
        .where('session_id', '=', id)
        .executeTakeFirst();
    expect((await waitFor(mailbox, 'unclaimed Claude mailbox')).host_id).toBeNull();
    await db
      .updateTable('agent_host_turns')
      .set({ queued_at: sql<Date>`clock_timestamp() - interval '36 minutes'` })
      .where('session_id', '=', id)
      .execute();
    const failure = await event(id, 'agent.error', ready.seq, 4000);
    expect(failure.payload).toMatchObject({
      code: 'driver_error',
      message: 'No agent host accepted the turn.',
    });
    expect((await event(id, 'turn.completed', failure.seq)).payload.stopReason).toBe('error');
    expect(await mailbox()).toBeUndefined();
    expect(await api.json<SessionDetail>('GET', `/api/sessions/${id}`)).toMatchObject({
      status: 'ready',
    });
  } finally {
    await closeHost();
  }
});

it('refuses unsupported real drivers in agent host mode', async () => {
  const response = await api.request('POST', '/api/sessions', { name: 'Unsafe', driver: 'codex' });
  expect(response.status).toBe(409);
  expect(await response.text()).toContain('cannot run in agent_host mode');
});

it('issues a Claude model credential only for a live hosted turn lease', async () => {
  const account = await api.json<AgentAccount>('POST', '/api/agent-accounts', {
    agent: 'claude-code',
    secret: ['sk', 'ant', `api03-Dummy${randomBytes(24).toString('hex')}`].join('-'),
  });
  const { id, sandboxId } = await attached(
    'Experimental Claude credential',
    'claude-code',
    account.id,
  );
  expect(provider.specs.get(sandboxId)?.agentHome).toBeUndefined();
  const current = await sandbox(sandboxId);
  await prompt(id, 'Use the hosted credential');
  const turn = await waitFor(
    async () =>
      db.selectFrom('agent_host_turns').selectAll().where('session_id', '=', id).executeTakeFirst(),
    'Claude mailbox',
  );
  const hostId = randomUUID();
  const credentials = servers[1]!.app.get(AgentCredentialsService);
  const tokens = servers[1]!.app.get(ModelGatewayTokensService);
  const subject = {
    sessionId: id,
    api: 'anthropic' as const,
    sandboxId,
    generation: current.generation,
    peerAddress: '127.0.0.1',
    hostLease: { turnId: turn.turn_id, hostId },
  };
  expect(await credentials.forHostedClaude(subject)).toBeNull();

  // Bind the synthetic host lease without launching either real CLI.
  await db
    .updateTable('agent_host_turns')
    .set({ host_id: hostId })
    .where('session_id', '=', id)
    .executeTakeFirst();
  const credential = await credentials.forHostedClaude(subject);
  expect(credential).toBeTypeOf('string');
  expect(await tokens.authorize(credential!, 'anthropic', '127.0.0.2')).toBeNull();
  expect(await tokens.authorize(credential!, 'anthropic', '127.0.0.1')).toBeNull();
  const request = tokens.authorize(credential!, 'anthropic', '127.0.0.1');
  const mailbox = new AgentHostMailbox(db, credentials);
  expect(
    await mailbox.host(hostId, { action: 'ready', sessionId: id, turnId: turn.turn_id }),
  ).toMatchObject({ active: true });
  expect(await request).toMatchObject({
    driver: 'claude-code',
    sessionId: id,
  });

  await db.deleteFrom('agent_host_turns').where('session_id', '=', id).execute();
  expect(await tokens.authorize(credential!, 'anthropic', '127.0.0.1')).toBeNull();
});
