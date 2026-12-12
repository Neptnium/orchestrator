import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { SessionDetail } from '@app/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import type { RunningServer } from '../src/server.js';
import {
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitForSandboxStart,
} from './harness.js';

const KiB = 1024;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let db: Db;
let api: ApiClient;
const provider = new StubSandboxProvider();
const runners: FakeRunner[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  // Scaled down: a 1 MiB store, 512 KiB and 3 files per user.
  config = testConfig(database.url, {
    ORCH_BLOB_MAX_STORE_BYTES: String(1024 * KiB),
    ORCH_ATTACHMENT_MAX_USER_BYTES: String(512 * KiB),
    ORCH_ATTACHMENT_MAX_USER_COUNT: '3',
  });
  server = await startTestServer(config, provider);
  db = server.app.get<Db>(DATABASE);
  api = new ApiClient(server.url);
  await api.login();
});

afterAll(async () => {
  for (const runner of runners) await runner.close();
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

async function newUser(): Promise<{ client: ApiClient; id: string }> {
  const id = randomUUID();
  const email = `attachments-${id}@example.com`;
  await db
    .insertInto('users')
    .values({ id, email, password_hash: await hashPassword('attachments-password') })
    .execute();
  const client = new ApiClient(server.url);
  await client.login(email, 'attachments-password');
  return { client, id };
}

function upload(client: ApiClient, bytes: number): Promise<Response> {
  return fetch(`${server.url}/api/attachments`, {
    method: 'POST',
    headers: {
      cookie: client.cookieHeader,
      'content-type': 'application/octet-stream',
      'x-attachment-name': 'filler.bin',
    },
    body: Buffer.alloc(bytes, 1),
  });
}

it('refuses uploads above the per-user quota before storing them, so tool outputs keep their space', async () => {
  const filler = await newUser();
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await upload(filler.client, 256 * KiB)).status);
  expect(statuses).toEqual([201, 201, 409]);
  const refused = await upload(filler.client, 1);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ statusCode: 409, code: 'limit_reached' });
  const stored = await db
    .selectFrom('attachments')
    .select('size')
    .where('owner_id', '=', filler.id)
    .execute();
  expect(stored.map(({ size }) => size)).toEqual([256 * KiB, 256 * KiB]);

  // The count quota, and the quota is per user: another user still uploads.
  const counted = await newUser();
  const small: number[] = [];
  for (let i = 0; i < 4; i++) small.push((await upload(counted.client, 1)).status);
  expect(small).toEqual([201, 201, 201, 409]);

  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'victim' });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect();
  await runner.nextCommand('session.attach');
  const output = 'line of build output\n'.repeat(400); // above the 1 KiB inline limit
  await runner.emit(session.id, 2, [
    {
      type: 'tool.result',
      payload: {
        turnId: 't',
        toolCallId: 'c',
        status: 'completed',
        output,
        truncated: false,
        blobKey: null,
      },
    },
  ]);
  const full = await api.request('GET', `/api/sessions/${session.id}/events/2/output`);
  expect(await full.text()).toBe(output);
});
