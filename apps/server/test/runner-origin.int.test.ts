import { rm } from 'node:fs/promises';
import { RUNNER_WS_PATH, type SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { RunningServer } from '../src/server.js';
import {
  RUNNER_EPOCH_HEADERS,
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

const provider = new StubSandboxProvider();
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let session: SessionDetail;

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, provider);
  const api = new ApiClient(server.url);
  await api.login();
  session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'Runner origin' });
  await waitForSandboxStart(api, session.id);
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

function runnerHeaders() {
  return {
    authorization: `Bearer ${provider.tokenOf(session.sandboxId ?? '')}`,
    'x-forwarded-for': provider.runnerAddress,
  };
}

function upgradeStatus(): Promise<number | undefined> {
  const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
    headers: { ...RUNNER_EPOCH_HEADERS, ...runnerHeaders() },
  });
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('open', () => {
      socket.close();
      resolve(101);
    });
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
}

async function gitCredentialStatus(): Promise<number> {
  const response = await new ApiClient(server.url).request(
    'POST',
    `/api/runner/sessions/${session.id}/git-credential`,
    {},
    runnerHeaders(),
  );
  await response.body?.cancel();
  return response.status;
}

it.each([
  { route: 'WebSocket upgrade', status: upgradeStatus, expected: 101 },
  { route: 'git credential request', status: gitCredentialStatus, expected: 400 },
])('checks the current socket peer of the $route', async ({ status, expected }) => {
  // The actual client is always on 127.0.0.1. Only Docker's observed
  // address changes, and claiming it in a forwarding header cannot help.
  provider.runnerAddress = '127.0.0.1';
  expect(await status()).toBe(expected);
  provider.runnerAddress = '192.0.2.10';
  expect(await status()).toBe(401);
  provider.runnerAddress = '';
  expect(await status()).toBe(401);
  provider.runnerAddress = '::ffff:7f00:1';
  expect(await status()).toBe(expected);
});
