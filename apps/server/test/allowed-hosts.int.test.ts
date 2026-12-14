import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { MODEL_GATEWAY_PATH, PREVIEW_GRANT_PATH, RUNNER_WS_PATH } from '@app/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { JsonLogger } from '../src/common/logger.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
} from './harness.js';

const publicOrigin = 'https://app.example.test';
const previewHost = `p8080-${randomUUID()}.preview.example.net`;
let server: RunningServer;
let dispose: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const database = await createTestDatabase();
  const config = testConfig(database.url, {
    ORCH_PUBLIC_ORIGIN: publicOrigin,
    ORCH_ALLOWED_HOSTS: 'external.example.test, 192.0.2.15, [2001:db8::10]',
    ORCH_INTERNAL_URL: 'http://peer.internal.test:3000',
    ORCH_RUNNER_SERVER_URL: 'ws://runner.internal.test:3000',
    ORCH_PREVIEW_HOST: 'preview.example.net',
    ORCH_METRICS_PORT: '0',
  });
  server = await startTestServer(config, new StubSandboxProvider());
  dispose = async () => {
    await server.close();
    await rm(config.blob.dir, { recursive: true, force: true });
    await database.drop();
  };
});

afterAll(async () => {
  await dispose?.();
});

interface Reply {
  status: number;
  contentType: string | undefined;
  body: string;
}

async function reply(response: IncomingMessage): Promise<Reply> {
  const chunks: Buffer[] = [];
  for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk);
  return {
    status: response.statusCode ?? 0,
    contentType: response.headers['content-type'],
    body: Buffer.concat(chunks).toString(),
  };
}

function httpReply(url: string, headers: Record<string, string> | string[]): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, (response) => {
      void reply(response).then(resolve, reject);
    });
    req.once('error', reject);
    req.end();
  });
}

async function httpStatus(
  url: string,
  headers: Record<string, string> | string[],
): Promise<number> {
  return (await httpReply(url, headers)).status;
}

function upgradeReply(url: string, headers: Record<string, string>): Promise<Reply> {
  const socket = new WebSocket(url.replace(/^http/, 'ws'), { headers });
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('unexpected-response', (_request, response) => {
      void reply(response).then(resolve, reject);
    });
    socket.once('open', () => {
      socket.close();
      resolve({ status: 101, contentType: undefined, body: '' });
    });
  });
}

async function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return (await upgradeReply(url, headers)).status;
}

function expectHostRefusal(response: Reply, host: string): void {
  expect(response.status).toBe(421);
  expect(response.contentType).toMatch(/^text\/plain\b/);
  expect(response.body).toContain('ORCH_ALLOWED_HOSTS');
  expect(response.body).toContain('ORCH_PUBLIC_ORIGIN');
  expect(response.body).not.toContain(host);
}

it('rejects unlisted public literals and DNS names with guidance and a rate-limited warning', async () => {
  const probe = `${server.url}/api/health/live`;
  const name = 'rebinding.example.test';
  const warn = vi.spyOn(JsonLogger.prototype, 'warn');
  try {
    expectHostRefusal(
      await httpReply(probe, { host: name, 'x-forwarded-host': 'app.example.test' }),
      name,
    );
    for (const host of [
      '8.8.8.8',
      '[2606:4700::1111]',
      '192.0.2.14',
      '[2001:db8::11]',
      'app.example.test:65536',
    ]) {
      expect(await httpStatus(probe, { host }), host).toBe(421);
    }
    expect(await httpStatus(probe, ['Host', 'app.example.test', 'Host', name])).toBe(421);
    expectHostRefusal(await httpReply(server.metricsUrl ?? '', { host: name }), name);
    const refusals = warn.mock.calls.filter(([message]) => message === 'request Host refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.[1]).toMatchObject({ host: name });
  } finally {
    warn.mockRestore();
  }
});

it('accepts known hosts, private literals and loopback on readiness probes', async () => {
  const probe = `${server.url}/api/health/ready`;
  for (const host of [
    'APP.example.test',
    'external.example.test:8080',
    '192.0.2.15',
    '[2001:0db8::10]',
    'localhost',
    '127.0.0.1:3000',
    '127.10.0.1',
    '10.23.1.2',
    '172.16.0.2',
    '192.168.10.2',
    '169.254.10.2',
    '[::1]',
    '[fd12::a]',
    '[fe80::a]',
    '[::ffff:192.168.10.2]',
    'server:3000',
    'peer.internal.test:3000',
    'runner.internal.test:3000',
  ]) {
    expect(await httpStatus(probe, { host }), host).toBe(200);
  }
});

it('rejects unrecognized hosts on upgrades and checks runner Origin before authentication', async () => {
  const url = `${server.url}${RUNNER_WS_PATH}`;
  const refusedHost = 'unlisted-upgrade.example.test';
  expectHostRefusal(await upgradeReply(url, { host: refusedHost }), refusedHost);
  expect(
    await upgradeStatus(url, {
      host: 'runner.internal.test',
      origin: 'https://outside.example.test',
    }),
  ).toBe(403);
  expect(await upgradeStatus(url, { host: 'runner.internal.test' })).toBe(401);
});

it('keeps canonical preview hosts on the dedicated listener for both protocols', async () => {
  const previewUrl = `http://127.0.0.1:${server.previewPort}`;
  expect(await httpStatus(`${previewUrl}${PREVIEW_GRANT_PATH}`, { host: previewHost })).toBe(401);
  const unknown = 'unlisted-preview.example.test';
  expectHostRefusal(
    await httpReply(`${previewUrl}${PREVIEW_GRANT_PATH}`, { host: unknown }),
    unknown,
  );
  expect(await httpStatus(`${server.url}/api/health/live`, { host: previewHost })).toBe(421);
  expect(
    await upgradeStatus(`${previewUrl}/`, { host: previewHost, origin: `https://${previewHost}` }),
  ).toBe(401);
  expect(await upgradeStatus(`${previewUrl}/`, { host: previewHost, origin: publicOrigin })).toBe(
    403,
  );
  expectHostRefusal(await upgradeReply(`${previewUrl}/`, { host: unknown }), unknown);
});

it('keeps Origin checks on HTTP mutations and uses the configured browser origin', async () => {
  const api = new ApiClient(server.url);
  const credentials = { email: ADMIN_EMAIL, password: ADMIN_PASSWORD };
  expect(
    (
      await api.request('POST', '/api/auth/login', credentials, {
        origin: 'https://outside.example.test',
      })
    ).status,
  ).toBe(403);
  expect(
    (await api.request('POST', '/api/auth/login', credentials, { origin: publicOrigin })).status,
  ).toBe(200);
  expect(
    (
      await api.request(
        'POST',
        `${MODEL_GATEWAY_PATH}/anthropic/v1/messages`,
        {},
        { origin: publicOrigin },
      )
    ).status,
  ).toBe(401);
});
