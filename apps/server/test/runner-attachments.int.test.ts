import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  ATTACHMENT_DOWNLOAD_HTTP_STATUS,
  AttachmentDownloadErrorSchema,
  runnerAttachmentPath,
  type AttachmentDownloadErrorCode,
  type AttachmentRef,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { DATABASE, type Db } from '../src/db/database.js';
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
let runner: FakeRunner;
let sessionId: string;
let token: string;
let ownerId: string;
let db: Db;
let blobs: BlobStore;
const provider = new StubSandboxProvider();
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  cleanups.unshift(() => database.drop());
  config = testConfig(database.url);
  cleanups.unshift(() => rm(config.blob.dir, { recursive: true, force: true }));
  server = await startTestServer(config, provider);
  cleanups.unshift(() => server.close());
  db = server.app.get<Db>(DATABASE);
  blobs = server.app.get<BlobStore>(BLOB_STORE);
  api = new ApiClient(server.url);
  await api.login();
  ownerId = (await api.json<{ id: string }>('GET', '/api/auth/me')).id;
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'Downloads' });
  sessionId = session.id;
  await waitForSandboxStart(api, sessionId);
  token = provider.tokenOf(session.sandboxId!);
  runner = new FakeRunner(server.url, session.sandboxId!, token);
  cleanups.unshift(() => runner.close());
  await runner.connect([], ['prompt.attachments']);
  await runner.nextCommand('session.attach');
});

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function upload(bytes: Buffer): Promise<AttachmentRef> {
  const response = await fetch(`${server.url}/api/attachments`, {
    method: 'POST',
    headers: {
      cookie: api.cookieHeader,
      'content-type': 'application/octet-stream',
      'x-attachment-name': 'example.bin',
    },
    body: new Uint8Array(bytes),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as AttachmentRef;
}

async function reference(ref: AttachmentRef): Promise<void> {
  await api.json('POST', `/api/sessions/${sessionId}/prompts`, {
    text: 'Read the attached file',
    attachmentIds: [ref.id],
  });
  expect(await runner.nextCommand('session.prompt')).toMatchObject({ attachments: [ref] });
}

function download(id: string, runnerToken: string | null = token): Promise<Response> {
  return fetch(`${server.url}${runnerAttachmentPath(sessionId, id)}`, {
    headers:
      runnerToken === null
        ? { cookie: api.cookieHeader }
        : { authorization: `Bearer ${runnerToken}` },
  });
}

async function expectError(response: Response, code: AttachmentDownloadErrorCode): Promise<void> {
  expect(response.status).toBe(ATTACHMENT_DOWNLOAD_HTTP_STATUS[code]);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(AttachmentDownloadErrorSchema.parse(await response.json())).toMatchObject({
    code,
    statusCode: response.status,
  });
}

function prefix(ref: AttachmentRef): string {
  return `attachments/${ownerId}/${ref.id}`;
}

it.each([
  ['nested', 160_000],
  ['flat', 17],
  ['nested', 0],
] as const)('streams a referenced %s blob with its exact length', async (layout, size) => {
  const bytes = Buffer.alloc(size, Buffer.from([0x00, 0x7f, 0xff]));
  const ref = await upload(bytes);
  await reference(ref);
  const base = prefix(ref);
  await blobs.deletePrefix(base);
  await blobs.put(layout === 'nested' ? `${base}/data` : base, bytes);

  const response = await download(ref.id);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/octet-stream');
  expect(response.headers.get('content-length')).toBe(String(ref.size));
  const body = Buffer.from(await response.arrayBuffer());
  expect(body).toEqual(bytes);
  expect(createHash('sha256').update(body).digest('hex')).toBe(ref.sha256);
});

it('refuses missing credentials, another sandbox and attachments absent from the session commands', async () => {
  const ref = await upload(Buffer.from('private bytes'));
  await expectError(await download(ref.id, null), 'unauthorized');
  await expectError(await download(ref.id, randomUUID()), 'unauthorized');
  await expectError(await download(ref.id), 'not_found');
  await expectError(await download(randomUUID()), 'not_found');
  await reference(ref);

  const other = await api.json<SessionDetail>('POST', '/api/sessions', { name: 'Other sandbox' });
  await waitForSandboxStart(api, other.id);
  await expectError(await download(ref.id, provider.tokenOf(other.sandboxId!)), 'not_found');
});

it('refuses a referenced attachment that is pending', async () => {
  const ref = await upload(Buffer.from('required bytes'));
  await reference(ref);
  // The pending state reaches main with attachment retention (PR #76).
  await sql`alter table attachments add column if not exists state text not null default 'ready'`.execute(
    db,
  );
  await sql`update attachments set state = 'pending' where id = ${ref.id}`.execute(db);
  await expectError(await download(ref.id), 'not_found');
});

it.each([
  ['short size', 'abc'],
  ['long size', 'correct bytes plus more'],
  ['hash', 'CORRECT bytes'],
  ['missing blob', null],
] as const)('refuses corrupt storage (%s)', async (_label, corruption) => {
  const ref = await upload(Buffer.from('correct bytes'));
  await reference(ref);
  const base = prefix(ref);
  await blobs.deletePrefix(base);
  if (corruption !== null) await blobs.put(`${base}/data`, Buffer.from(corruption));
  await expectError(await download(ref.id), 'internal');
});

it('reports when the authenticated sandbox session has ended', async () => {
  const ref = await upload(Buffer.from('old bytes'));
  await reference(ref);
  await db.updateTable('sessions').set({ status: 'failed' }).where('id', '=', sessionId).execute();
  await expectError(await download(ref.id), 'session_closed');
});
