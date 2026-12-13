import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNNER_CA_CERT_ENV, RUNNER_WS_PATH, type SessionDetail } from '@app/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DATABASE, type Db } from '../src/db/database.js';
import { parseEnvironmentKey } from '../src/environment/environment-cipher.js';
import { generateRunnerCa } from '../src/runner-tls/certificates.js';
import type { RunningServer } from '../src/server.js';
import {
  RUNNER_EPOCH_HEADERS,
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let provider: StubSandboxProvider;
let workDir: string;
let server: RunningServer | undefined;

beforeEach(async () => {
  database = await createTestDatabase();
  provider = new StubSandboxProvider();
  workDir = await mkdtemp(join(tmpdir(), 'runner-tls-test-'));
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await database.drop();
  await rm(workDir, { recursive: true, force: true });
});

async function start(overrides: Record<string, string>): Promise<RunningServer> {
  await server?.close();
  server = undefined;
  server = await startTestServer(
    testConfig(database.url, {
      ORCH_BLOB_DIR: workDir,
      ORCH_RUNNER_TLS_PORT: '0',
      ORCH_RUNNER_SERVER_URL: 'wss://127.0.0.1:3443',
      ...overrides,
    }),
    provider,
  );
  return server;
}

async function provision(baseUrl: string, name: string) {
  const api = new ApiClient(baseUrl);
  await api.login();
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name });
  await waitForSandboxStart(api, session.id);
  const sandboxId = session.sandboxId ?? '';
  const env = provider.specs.get(sandboxId)?.env;
  return { session, env, authorization: `Bearer ${provider.tokenOf(sandboxId)}` };
}

function upgrade(
  baseUrl: string,
  authorization: string,
  ca?: string,
  headers: Record<string, string> = {},
): Promise<number> {
  const ws = new WebSocket(baseUrl.replace(/^http/, 'ws') + RUNNER_WS_PATH, {
    headers: { ...RUNNER_EPOCH_HEADERS, authorization, ...headers },
    ca,
  });
  return new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.once('open', () => {
      ws.once('close', () => {
        resolve(101);
      });
      ws.close();
    });
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
  });
}

function postOverTls(
  url: string,
  authorization: string,
  ca?: string,
  servername?: string,
): Promise<number> {
  const body = JSON.stringify({ requestId: randomUUID() });
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        ca,
        servername,
        headers: {
          authorization,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (response) => {
        response.resume();
        response.once('end', () => {
          resolve(response.statusCode ?? 0);
        });
      },
    );
    req.once('error', reject);
    req.end(body);
  });
}

it('keeps old runners connected during migration and enforces TLS after restart', async () => {
  const old = await start({
    ORCH_RUNNER_TLS_MODE: 'off',
    ORCH_RUNNER_SERVER_URL: 'ws://server:3000',
  });
  const legacy = await provision(old.url, 'legacy runner');
  expect(legacy.env?.[RUNNER_CA_CERT_ENV]).toBeUndefined();

  const firstKey = randomBytes(32).toString('base64');
  const compatible = await start({
    ORCH_ENVIRONMENT_KEY: firstKey,
    ORCH_RUNNER_TLS_MODE: 'compatibility',
  });
  const legacyPath = `/api/runner/sessions/${legacy.session.id}/environment`;
  const legacyRequest = () => ({
    method: 'POST',
    headers: { authorization: legacy.authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID() }),
  });
  expect(await upgrade(compatible.url, legacy.authorization)).toBe(101);
  const plain = await fetch(compatible.url + legacyPath, legacyRequest());
  expect(plain.status).toBe(200);
  await plain.body?.cancel();

  const provisioned = await provision(compatible.url, 'TLS runner');
  expect(provisioned.env?.ORCH_SERVER_URL).toBe('wss://127.0.0.1:3443');
  const ca = provisioned.env?.[RUNNER_CA_CERT_ENV];
  expect(ca).toBeDefined();
  const first = await compatible.app
    .get<Db>(DATABASE)
    .selectFrom('runner_ca')
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(first.certificate.trim()).toBe(ca?.trim());
  expect(first.key_id).toBe(parseEnvironmentKey(firstKey).id);
  expect(first.sealed.includes('PRIVATE KEY')).toBe(false);

  const nextKey = randomBytes(32).toString('base64');
  const strict = await start({
    ORCH_ENVIRONMENT_KEY: nextKey,
    ORCH_ENVIRONMENT_PREVIOUS_KEYS: firstKey,
    ORCH_RUNNER_TLS_MODE: 'required',
  });
  const rotated = await strict.app
    .get<Db>(DATABASE)
    .selectFrom('runner_ca')
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(rotated.certificate).toBe(first.certificate);
  expect(rotated.key_id).toBe(parseEnvironmentKey(nextKey).id);
  expect(rotated.sealed.equals(first.sealed)).toBe(false);

  expect(await upgrade(strict.url, legacy.authorization)).toBe(403);
  const refused = await fetch(strict.url + legacyPath, legacyRequest());
  expect(refused.status).toBe(403);
  await refused.body?.cancel();
  expect(strict.runnerTlsUrl).not.toBeNull();
  const endpoint = strict.runnerTlsUrl ?? '';
  const path = `/api/runner/sessions/${provisioned.session.id}/environment`;
  expect(await upgrade(endpoint, provisioned.authorization, ca)).toBe(101);
  expect(await upgrade(endpoint, provisioned.authorization, ca, { host: 'outside.example' })).toBe(
    421,
  );
  expect(
    await upgrade(endpoint, provisioned.authorization, ca, { origin: 'https://outside.example' }),
  ).toBe(403);
  expect(await postOverTls(endpoint + path, provisioned.authorization, ca)).toBe(200);
  expect(await postOverTls(endpoint + '/api/health', provisioned.authorization, ca)).toBe(404);
  await expect(upgrade(endpoint, provisioned.authorization)).rejects.toMatchObject({
    code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  });
  await expect(
    postOverTls(endpoint + path, provisioned.authorization, ca, 'wrong.example'),
  ).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
});

it('provisions only the public certificate when a CA is supplied by files', async () => {
  const ca = await generateRunnerCa();
  const certificateFile = join(workDir, 'ca.pem');
  const keyFile = join(workDir, 'ca.key');
  // A combined PEM may be mounted as the certificate. Only the public block
  // is needed by runners, regardless of what else the file contains.
  await writeFile(certificateFile, ca.certificate + ca.key, { mode: 0o600 });
  await writeFile(keyFile, ca.key, { mode: 0o600 });
  const running = await start({
    ORCH_RUNNER_TLS_MODE: 'required',
    ORCH_RUNNER_CA_CERT_FILE: certificateFile,
    ORCH_RUNNER_CA_KEY_FILE: keyFile,
  });
  const { env, authorization } = await provision(running.url, 'external CA runner');
  expect(env?.[RUNNER_CA_CERT_ENV]).toBe(new X509Certificate(ca.certificate).toString());
  expect(await upgrade(running.runnerTlsUrl ?? '', authorization, env?.[RUNNER_CA_CERT_ENV])).toBe(
    101,
  );
  expect(
    await running.app.get<Db>(DATABASE).selectFrom('runner_ca').selectAll().executeTakeFirst(),
  ).toBeUndefined();
});
