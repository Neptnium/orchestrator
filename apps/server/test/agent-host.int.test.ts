import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type EventsPage, type SessionDetail, type SessionEvent } from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AgentCredentialsService } from '../src/agent-credentials/agent-credentials.service.js';
import { ModelGatewayTokensService } from '../src/model-gateway/model-gateway-tokens.service.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

const provider = new StubSandboxProvider();
const token = randomBytes(32).toString('hex');
const servers: RunningServer[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
let api: ApiClient;
let db: Db;
let scratch: string;

beforeAll(async () => {
  const database = await createTestDatabase();
  cleanups.push(database.drop);
  scratch = await mkdtemp('/tmp/orch-host-test-');
  cleanups.push(() => rm(scratch, { recursive: true, force: true }));
  await promisify(execFile)(process.execPath, ['bundle.mjs'], {
    cwd: fileURLToPath(new URL('../../runner/', import.meta.url)),
    env: { ...process.env, ORCH_BUNDLE_OUTDIR: scratch },
  });
  for (let replica = 0; replica < 2; replica++) {
    const config = testConfig(database.url, {
      ORCH_AGENT_HOST_TOKEN: token,
      ORCH_AGENT_HOST_EXPERIMENTAL_CLAUDE: 'true',
      ANTHROPIC_API_KEY: `test-${randomBytes(24).toString('hex')}`,
      ORCH_AGENT_EXECUTION_MODE: 'agent_host',
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '1',
      ORCH_MONITOR_INTERVAL_MS: '60000',
    });
    cleanups.push(() => rm(config.blob.dir, { recursive: true, force: true }));
    const server = await startTestServer(config, provider);
    servers.push(server);
    cleanups.push(() => server.close());
  }
  db = servers[0]!.app.get<Db>(DATABASE);
  api = new ApiClient(servers[0]!.url);
  await api.login();
});

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function startProcess(env: NodeJS.ProcessEnv, logs?: (line: string) => void) {
  const child = spawn(process.execPath, [join(scratch, 'runner.mjs')], {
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

function startHost(listRoundTripMs: number[] = []) {
  const { stop } = startProcess(
    {
      ORCH_AGENT_HOST_ROLE: 'host',
      ORCH_AGENT_HOST_URL: servers[1]!.url.replace('http:', 'ws:'),
      ORCH_AGENT_HOST_TOKEN: token,
      ORCH_AGENT_HOST_CONCURRENCY: '1',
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
    ORCH_SERVER_URL: servers[0]!.url,
    ORCH_DATA_DIR: dir,
  });
}

async function event<T extends SessionEvent['type']>(sessionId: string, type: T, after = 0) {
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
    20000,
  );
}

function sandbox(sandboxId: string) {
  return db
    .selectFrom('sandboxes')
    .selectAll()
    .where('id', '=', sandboxId)
    .executeTakeFirstOrThrow();
}

async function attached(name: string, driver: 'fake' | 'claude-code' = 'fake') {
  const result = await api.json<SessionDetail>('POST', '/api/sessions', { name, driver });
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

it('routes workspace tools across two gateway replicas, then runs another turn after idle wake', async () => {
  const hostedListMs: number[] = [];
  const closeHost = startHost(hostedListMs);
  const { id, sandboxId, dir, runner, ready } = await attached('Hosted tools');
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

  await prompt(id, '[fake:remember] preserved through wake');
  const remembered = await event(id, 'turn.completed', completed.seq);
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
  await event(id, 'session.sleeping', completed.seq);
  await tick();
  await waitFor(
    async () => ((await sandbox(sandboxId)).status === 'sleeping' ? true : undefined),
    'sleeping sandbox',
  );
  await runner.stop();

  await prompt(id, '[fake:recall]');
  await tick();
  await waitForSandboxStart(api, id);
  startSandbox(sandboxId, dir);
  const resumedAgent = await event(id, 'session.resume_result', completed.seq);
  expect(resumedAgent.payload.error).toBeNull();
  await tick();
  const recalled = await event(id, 'assistant.delta', resumedAgent.seq);
  expect(recalled.payload.text).toBe('preserved through wake');
  const resumed = await event(id, 'turn.completed', recalled.seq);
  expect(resumed.payload.stopReason).toBe('end_turn');
  await closeHost();
});

it('fails the in-flight turn when the host disappears and allows a new turn on a replacement', async () => {
  const closeHost = startHost();
  const { id, ready } = await attached('Host failure');
  await prompt(id, 'Wait for command approval');
  const permission = await event(id, 'permission.requested', ready.seq);
  await closeHost();
  const failed = await event(id, 'turn.completed', permission.seq);
  expect(failed.payload.stopReason).toBe('error');

  const closeReplacement = startHost();
  await prompt(id, 'Run on the replacement host');
  const pending = await event(id, 'permission.requested', failed.seq);
  await approve(id, pending.payload.requestId);
  expect((await event(id, 'turn.completed', pending.seq)).payload.stopReason).toBe('end_turn');
  await closeReplacement();
});

it('fences the host lease when its sandbox disappears', async () => {
  const closeHost = startHost();
  const { id, sandboxId, runner, ready } = await attached('Sandbox failure');
  await prompt(id, 'Wait for command approval');
  const permission = await event(id, 'permission.requested', ready.seq);
  await provider.stop(sandboxId);
  await runner.stop();
  await tick();
  await event(id, 'session.crashed', permission.seq);

  const other = await attached('Turn after sandbox loss');
  await prompt(other.id, 'The same host is free again');
  const pending = await event(other.id, 'permission.requested', other.ready.seq);
  await approve(other.id, pending.payload.requestId);
  expect((await event(other.id, 'turn.completed', pending.seq)).payload.stopReason).toBe(
    'end_turn',
  );
  await closeHost();
});

it('refuses unsupported real drivers in agent host mode', async () => {
  const response = await api.request('POST', '/api/sessions', { name: 'Unsafe', driver: 'codex' });
  expect(response.status).toBe(409);
  expect(await response.text()).toContain('cannot run in agent_host mode');
});

it('issues a Claude model credential only for a live hosted turn lease', async () => {
  const { id, sandboxId } = await attached('Experimental Claude credential', 'claude-code');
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
  expect(await tokens.authorize(credential!, 'anthropic', '127.0.0.1')).toMatchObject({
    driver: 'claude-code',
    sessionId: id,
  });

  await db.deleteFrom('agent_host_turns').where('session_id', '=', id).execute();
  expect(await tokens.authorize(credential!, 'anthropic', '127.0.0.1')).toBeNull();
});
