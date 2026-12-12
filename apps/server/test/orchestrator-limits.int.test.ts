// The server-wide sandbox limit, as the orchestrator's tools and its home
// report it: a server with room for two sandboxes.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  OrchestratorHomeSchema,
  type OrchestratorToolRequest,
  type Project,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/config.js';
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

const provider = new StubSandboxProvider();
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: AppConfig;
let server: RunningServer;
let api: ApiClient;
let runner: FakeRunner | undefined;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url, {
    ORCH_MAX_SANDBOXES: '2',
    ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES: 'orch-sandbox:local',
  });
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
});

afterAll(async () => {
  await runner?.close();
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function createProject(): Promise<Project> {
  return api.json<Project>('POST', '/api/projects', {
    name: `project ${randomUUID().slice(0, 8)}`,
    repoUrl: 'https://example.com/acme/app.git',
  });
}

it('answers limit_reached when the server has no room for another sandbox', async () => {
  const project = await createProject();
  const path = `/api/projects/${project.id}/orchestrator`;
  const home = OrchestratorHomeSchema.parse(await api.json('POST', path, {}));
  const lead = home.session;
  const sandboxId = lead?.sandboxId ?? null;
  if (lead === null || sandboxId === null) throw new Error('No orchestrator session');
  await waitForSandboxStart(api, lead.id);
  runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  await runner.connect([], ['orchestrator.tools', 'orchestrator.prompts']);
  await runner.nextCommand('session.attach');

  const create: OrchestratorToolRequest = {
    op: 'create_worker',
    title: 'A task',
    name: null,
    prompt: 'Do the task.',
    driver: null,
    model: null,
    effort: null,
    approvalMode: null,
  };
  const first = await runner.orchestrate(lead.id, create);
  if (first.status !== 'ok' || first.response.op !== 'create_worker') {
    throw new Error(`The first worker was refused: ${JSON.stringify(first)}`);
  }
  const worker = first.response.worker;

  // The orchestrator and its worker fill the server.
  const refusedId = randomUUID();
  expect(await runner.orchestrate(lead.id, create, refusedId)).toEqual({
    status: 'error',
    error: {
      code: 'limit_reached',
      message: 'The server already runs 2 sandboxes, its limit; stop a worker first.',
    },
  });
  const workers = async (): Promise<string[]> =>
    (await api.json<SessionDetail[]>('GET', `/api/sessions?projectId=${project.id}`))
      .filter((session) => session.role === 'worker')
      .map((session) => session.id);
  expect(await workers()).toEqual([worker.sessionId]);

  // The home of another project cannot start its session either: 429, as "+ Task".
  const elsewhere = await createProject();
  const full = await api.request('POST', `/api/projects/${elsewhere.id}/orchestrator`, {});
  expect(full.status).toBe(429);

  // A refusal is not remembered: the same request succeeds once there is room.
  const stopped = await runner.orchestrate(lead.id, {
    op: 'stop_worker',
    workerSessionId: worker.sessionId,
  });
  expect(stopped).toMatchObject({
    status: 'ok',
    response: { worker: { sessionId: worker.sessionId } },
  });
  await waitFor(async () => {
    const detail = await api.json<SessionDetail>('GET', `/api/sessions/${worker.sessionId}`);
    return detail.status === 'stopped' ? true : undefined;
  }, 'the worker stopped');
  const retried = await runner.orchestrate(lead.id, create, refusedId);
  expect(retried).toMatchObject({ status: 'ok', response: { op: 'create_worker' } });
  expect(await workers()).toHaveLength(2);
});
