import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type AgentModel,
  type EventsPage,
  RUNNER_CAPABILITIES,
  type SessionDetail,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
const provider = new StubSandboxProvider();
const cleanups: (() => Promise<void>)[] = [];

/** A Codex catalog: fast mode on one model only. */
const models: AgentModel[] = [
  {
    id: 'fast-model',
    label: 'Fast Model',
    isDefault: true,
    supportedEfforts: [],
    supportedOptions: { fastMode: true },
  },
  { id: 'plain-model', label: 'Plain Model', isDefault: false, supportedEfforts: [] },
];

/**
 * Starts a session's runner and answers its attach.
 * @param session - The session.
 * @param capabilities - What the runner announces.
 * @returns The runner, its attach command and the next seq to write.
 */
async function attachRunner(session: SessionDetail, capabilities: readonly string[]) {
  const sandboxId = session.sandboxId!;
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(() => runner.close());
  await runner.connect([], [...capabilities]);
  const attach = await runner.nextCommand('session.attach');
  return { runner, attach, seq: attach.nextSeq };
}

/** Reports the catalog through a first session, so the server knows it. */
async function reportCatalog(): Promise<void> {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'catalog',
    driver: 'codex',
  });
  const { runner, seq } = await attachRunner(session, ['agent.models']);
  await runner.emit(session.id, seq, [
    { type: 'agent.models', payload: { driver: 'codex', models, currentModelId: 'fast-model' } },
  ]);
  await runner.close();
}

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
  await reportCatalog();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

it('refuses at creation the options the driver or the model does not take', async () => {
  const create = (body: object) =>
    api.request('POST', '/api/sessions', { name: 'options', driver: 'codex', ...body });
  const ultracode = await create({ agentOptions: { ultracode: true } });
  expect(ultracode.status).toBe(400);
  expect(await ultracode.text()).toContain('Codex has no ultracode');
  const plain = await create({ model: 'plain-model', agentOptions: { fastMode: true } });
  expect(plain.status).toBe(400);
  expect(await plain.text()).toContain('Plain Model does not take fast mode');
  // Off is always accepted, and stored as none.
  const off = await create({ model: 'plain-model', agentOptions: { fastMode: false } });
  expect(off.status).toBe(201);
  expect(((await off.json()) as SessionDetail).agentOptions).toBeUndefined();
});

it('stores the options, carries them to the runner and projects their changes', async () => {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'fast',
    driver: 'codex',
    agentOptions: { fastMode: true },
  });
  expect(session.agentOptions).toEqual({ fastMode: true });
  const { runner, attach, seq } = await attachRunner(session, RUNNER_CAPABILITIES);
  expect(attach.agentOptions).toEqual({ fastMode: true });
  const history = await api.json<EventsPage>('GET', `/api/sessions/${session.id}/events`);
  expect(history.events[0]).toMatchObject({
    type: 'session.created',
    payload: { agentOptions: { fastMode: true } },
  });
  await runner.emit(session.id, seq, [
    { type: 'agent.models', payload: { driver: 'codex', models, currentModelId: 'fast-model' } },
  ]);

  // Codex has no auto-compact window; the session's own catalog is the reference.
  const window = await api.request('POST', `/api/sessions/${session.id}/config`, {
    agentOptions: { autoCompactWindow: '200k' },
  });
  expect(window.status).toBe(400);
  const switchToPlain = await api.request('POST', `/api/sessions/${session.id}/config`, {
    model: 'plain-model',
    agentOptions: { fastMode: true },
  });
  expect(switchToPlain.status).toBe(400);
  // A change that turns nothing on is never refused.
  expect(
    (
      await api.request('POST', `/api/sessions/${session.id}/config`, {
        agentOptions: { ultracode: false, autoCompactWindow: null },
      })
    ).status,
  ).toBe(202);
  await runner.nextCommand('session.configure');

  expect(
    (
      await api.request('POST', `/api/sessions/${session.id}/config`, {
        agentOptions: { fastMode: false },
      })
    ).status,
  ).toBe(202);
  const configure = await runner.nextCommand('session.configure');
  expect(configure.agentOptions).toEqual({ fastMode: false });
  // The runner's whole configuration has no options: the session has none.
  await runner.emit(session.id, seq + 1, [
    {
      type: 'session.configured',
      payload: {
        commandId: configure.commandId,
        model: null,
        effort: null,
        approvalMode: 'approve_for_me',
      },
    },
  ]);
  const detail = await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
  expect(detail.agentOptions).toBeUndefined();
});

it('keeps options off a runner without agent options', async () => {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'older runner',
    driver: 'codex',
    agentOptions: { fastMode: true },
  });
  const { attach } = await attachRunner(
    session,
    RUNNER_CAPABILITIES.filter((capability) => capability !== 'agent_options'),
  );
  expect(attach).not.toHaveProperty('agentOptions');
  // The row says what runs: no options.
  expect(
    (await api.json<SessionDetail>('GET', `/api/sessions/${session.id}`)).agentOptions,
  ).toBeUndefined();
  const response = await api.request('POST', `/api/sessions/${session.id}/config`, {
    agentOptions: { fastMode: false },
  });
  expect(response.status).toBe(409);
  // Settings without options still reach it.
  expect(
    (await api.request('POST', `/api/sessions/${session.id}/config`, { effort: null })).status,
  ).toBe(202);
});

it('reads a random id as not found, not as a catalog problem', async () => {
  const response = await api.request('POST', `/api/sessions/${randomUUID()}/config`, {
    agentOptions: { fastMode: true },
  });
  expect(response.status).toBe(404);
});
