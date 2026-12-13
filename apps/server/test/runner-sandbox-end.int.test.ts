// SEC-15: a runner connection does not outlive its sandbox. A token taken out
// of a sandbox keeps nothing once the sandbox stops or crashes: the server
// closes its connection, refuses it on reconnect and before `welcome`, and
// answers the ended session's Files panel itself.
import { rm } from 'node:fs/promises';
import {
  PROTOCOL_VERSION,
  RUNNER_WS_PATH,
  WorkspaceApiErrorSchema,
  type ServerMessage,
  type SessionDetail,
  type WorkspaceRpcResult,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  RUNNER_EPOCH_HEADERS,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
const provider = new StubSandboxProvider();
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

const planted = {
  status: 'ok',
  response: {
    op: 'list',
    path: '',
    entries: [{ name: 'planted.txt', type: 'file', size: 7, git: null }],
    truncated: false,
  },
} as const satisfies WorkspaceRpcResult;

/**
 * Creates a session and connects a runner, standing for whoever holds the
 * sandbox's token, that answers every workspace request with planted files.
 */
async function attached(name: string) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  cleanups.push(() => runner.close());
  await runner.connect([], ['workspace.rpc']);
  runner.socket?.on('message', (data: Buffer) => {
    const message = JSON.parse(data.toString('utf8')) as ServerMessage;
    if (message.type !== 'workspace.request') return;
    runner.send({
      type: 'workspace.response',
      requestId: message.requestId,
      sessionId: message.sessionId,
      result: planted,
    });
  });
  await runner.nextCommand('session.attach');
  return { sessionId: session.id, sandboxId, runner };
}

async function closedByServer(runner: FakeRunner, timeoutMs = 10_000): Promise<void> {
  await waitFor(
    () => (runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
    'the server closes the runner connection',
    timeoutMs,
  );
  expect(runner.received).toContainEqual(expect.objectContaining({ type: 'error' }));
}

async function sessionStatus(sessionId: string): Promise<string> {
  return (await api.json<SessionDetail>('GET', `/api/sessions/${sessionId}`)).status;
}

describe('SEC-15: runner connections end with their sandbox', () => {
  it('closes the connection when the session stops, refuses the token, and keeps the Files panel away from it', async () => {
    const { sessionId, sandboxId, runner } = await attached('stopped');
    const tree = `/api/sessions/${sessionId}/workspace/tree`;
    expect((await api.request('GET', tree)).status).toBe(200);

    await api.json('POST', `/api/sessions/${sessionId}/stop`);
    await runner.nextCommand('session.detach');
    await runner.emit(sessionId, 2, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    await waitFor(
      async () => ((await sessionStatus(sessionId)) === 'stopped' ? true : undefined),
      'stopped',
    );

    // The stopped session's files are not asked of whatever holds the token.
    const response = await api.request('GET', tree);
    expect(response.status).toBe(409);
    expect(WorkspaceApiErrorSchema.parse(await response.json()).code).toBe('workspace_unavailable');
    await closedByServer(runner);
    const again = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    cleanups.push(() => again.close());
    await expect(again.connect()).rejects.toThrow('HTTP 401');
  });

  it('closes the connection when the sandbox crashes', async () => {
    const { sessionId, sandboxId, runner } = await attached('crashed');
    provider.states.set(sandboxId, {
      status: 'exited',
      exitCode: 1,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    await waitFor(
      async () => ((await sessionStatus(sessionId)) === 'crashed' ? true : undefined),
      'crashed',
    );
    await closedByServer(runner);
  });

  it('does not welcome a connection whose sandbox ended after its upgrade', async () => {
    const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'race' });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(api, session.id);
    const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
      headers: { ...RUNNER_EPOCH_HEADERS, authorization: `Bearer ${provider.tokenOf(sandboxId)}` },
    });
    cleanups.push(async () => {
      socket.terminate();
      await Promise.resolve();
    });
    const received: ServerMessage[] = [];
    socket.on('message', (data: Buffer) => {
      received.push(JSON.parse(data.toString('utf8')) as ServerMessage);
    });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    // The sandbox ends between the upgrade and the hello.
    const db = server.app.get<Db>(DATABASE);
    await db
      .updateTable('sandboxes')
      .set({ status: 'stopped', ended_at: sql<Date>`now()` })
      .where('id', '=', sandboxId)
      .execute();
    socket.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        sandboxId,
        runnerVersion: 'test',
        sessions: [],
      }),
    );
    await waitFor(
      () => (socket.readyState === WebSocket.CLOSED ? true : undefined),
      'the server closes the connection',
    );
    expect(received.map((message) => message.type)).toEqual(['error']);
  });

  it('closes the connection of a sandbox ended elsewhere at the next liveness pass', async () => {
    const { sandboxId, runner } = await attached('ended-elsewhere');
    // Another server instance (or a lost signal): only the row says it ended.
    const db = server.app.get<Db>(DATABASE);
    await db
      .updateTable('sandboxes')
      .set({ status: 'stopped', ended_at: sql<Date>`now()` })
      .where('id', '=', sandboxId)
      .execute();
    await closedByServer(runner, 25_000);
  });
});
