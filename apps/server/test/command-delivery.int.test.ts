import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { type CommandAccepted, type SessionDetail } from '@app/protocol';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DATABASE, type Db } from '../src/db/database.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import { CommandsService } from '../src/sessions/commands.service.js';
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

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];

async function startServer() {
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
}

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  await startServer();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function connect(session: SessionDetail, capabilities: string[]) {
  const sandboxId = session.sandboxId!;
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([{ sessionId: session.id, lastSeq: 1 }], capabilities);
  return runner;
}

async function attached(capabilities: string[]) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'delivery' });
  await waitForSandboxStart(api, session.id);
  const runner = await connect(session, capabilities);
  await runner.nextCommand('session.attach');
  await runner.emit(session.id, 2, [
    {
      type: 'session.ready',
      payload: { workdir: '/workspace', driver: 'fake', runnerVersion: 'test' },
    },
  ]);
  return { session, runner, path: `/api/sessions/${session.id}` };
}

function commandStatus(commandId: string) {
  return server.app
    .get<Db>(DATABASE)
    .selectFrom('runner_commands')
    .select('status')
    .where('id', '=', commandId)
    .executeTakeFirstOrThrow();
}

function confirmations(runner: FakeRunner): string[] {
  return runner.received.flatMap((message) =>
    message.type === 'command.settled' ? message.commandIds : [],
  );
}

it('F12: polls for missed signals, redelivers after an ack deadline, and recovers settlement after a restart', async () => {
  const { session, runner, path } = await attached(['command.receipts']);
  expect(runner.welcome?.commandReceipts).toBe(true);
  vi.spyOn(server.app.get(CommandsService), 'notify').mockImplementation(() => undefined);
  const { commandId } = await api.json<CommandAccepted>('POST', `${path}/prompts`, {
    text: 'deliver despite the missing bus signal',
  });
  const deliveries = () =>
    runner.received.filter((m) => m.type === 'command' && m.command.commandId === commandId);
  await waitFor(() => deliveries().length === 1 || undefined, 'polled delivery', 6_000);
  expect(await commandStatus(commandId)).toEqual({ status: 'pending' });
  await waitFor(
    () => runner.socket?.readyState === WebSocket.CLOSED || undefined,
    'overdue acknowledgement closed the socket',
    16_000,
  );
  expect(deliveries()).toHaveLength(1);

  const reconnected = await connect(session, ['command.receipts']);
  expect((await reconnected.nextCommand('session.prompt')).commandId).toBe(commandId);
  await waitFor(() => confirmations(reconnected).includes(commandId) || undefined, 'settlement');
  expect(await commandStatus(commandId)).toEqual({ status: 'acked' });

  await server.close();
  await startServer();
  const restarted = await connect(session, ['command.receipts']);
  const unknown = randomUUID();
  restarted.send({ type: 'command.receipts', commandIds: [commandId, unknown] });
  await waitFor(() => confirmations(restarted).includes(commandId) || undefined, 'reconciliation');
  expect(confirmations(restarted)).toEqual([commandId]);
  expect(restarted.received.some((m) => m.type === 'command')).toBe(false);
}, 25_000);

it('F12: polls for legacy runners without sending receipt messages', async () => {
  const { runner, path } = await attached([]);
  expect(runner.welcome?.commandReceipts).toBeUndefined();
  vi.spyOn(server.app.get(CommandsService), 'notify').mockImplementation(() => undefined);
  const { commandId } = await api.json<CommandAccepted>('POST', `${path}/prompts`, {
    text: 'legacy runner',
  });
  expect((await runner.nextCommand('session.prompt', 6_000)).commandId).toBe(commandId);
  await waitFor(
    async () => (await commandStatus(commandId)).status === 'acked' || undefined,
    'ack',
  );
  expect(confirmations(runner)).toEqual([]);
});

it('F12: tells callers stop can cancel queued input and rejects input that loses the stop race', async () => {
  const { runner, path } = await attached(['session.configure']);
  await runner.close();
  const accepted = await api.request('POST', `${path}/prompts`, { text: 'queued before stop' });
  expect(accepted.status).toBe(202);
  const { commandId, mayBeCancelledOnStop } = (await accepted.json()) as CommandAccepted;
  expect(mayBeCancelledOnStop).toBe(true);
  expect(await commandStatus(commandId)).toEqual({ status: 'pending' });

  // Hold a configuration request after its first status check.
  const sandboxes = server.app.get(SandboxesService);
  const find = sandboxes.find.bind(sandboxes);
  let markEntered: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let release: () => void = () => undefined;
  const proceed = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(sandboxes, 'find').mockImplementationOnce(async (id) => {
    markEntered();
    await proceed;
    return find(id);
  });
  const racing = api.request('POST', `${path}/config`, { model: 'new-model' });
  try {
    await entered;
    expect((await api.request('POST', `${path}/stop`)).status).toBe(202);
  } finally {
    release();
  }
  expect((await racing).status).toBe(409);
  await waitFor(
    async () => (await commandStatus(commandId)).status === 'rejected' || undefined,
    'queued command cancelled by stop',
  );
});
