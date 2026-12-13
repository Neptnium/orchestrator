// F08: a runner hello that wins the race with the monitor's Docker inspection
// must cancel the startup timeout. No real driver runs.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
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
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let server: RunningServer;
let config: ReturnType<typeof testConfig>;
let provider: StubSandboxProvider;
let api: ApiClient;
let db: Db;
let sandboxes: SandboxesService;
let sandboxId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  provider = new StubSandboxProvider();
  server = await startTestServer(config, provider);
  db = server.app.get<Db>(DATABASE);
  sandboxes = server.app.get(SandboxesService);
  sandboxes.stop(); // Drive exactly one monitor pass, without background timing.
  api = new ApiClient(server.url);
  await api.login();
  const session = await api.json<SessionDetail>('POST', '/api/sessions', {
    name: 'review monitor race',
    driver: 'fake',
  });
  sandboxId = session.sandboxId!;
  await waitFor(async () => {
    const row = await sandboxes.find(sandboxId);
    return row?.status === 'starting' ? row : undefined;
  }, 'sandbox starting');
  await db
    .updateTable('sandboxes')
    .set({ started_at: new Date(0) })
    .where('id', '=', sandboxId)
    .execute();

  const inspect = provider.inspect.bind(provider);
  const spy = vi.spyOn(provider, 'inspect').mockImplementation(async (id) => {
    // The monitor has already read "starting". A hello wins while Docker is awaited.
    await sandboxes.runnerConnected({ sandboxId: id, generation: 1 }, [], randomUUID());
    expect((await sandboxes.find(id))?.status).toBe('running');
    return inspect(id);
  });
  await sandboxes.monitorTick();
  spy.mockRestore();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

it('F08: a runner hello during inspection cancels the startup timeout', async () => {
  expect((await sandboxes.find(sandboxId))?.status).toBe('running');
  expect(provider.states.has(sandboxId)).toBe(true);
});
