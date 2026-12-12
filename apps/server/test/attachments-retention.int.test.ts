import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type AttachmentRef,
  type CommandAccepted,
  RUNNER_CAPABILITIES,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { AttachmentRetentionService } from '../src/jobs/attachment-retention.service.js';
import { JobsService } from '../src/jobs/jobs.service.js';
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

it('records an upload as pending before its bytes, so the sweep removes what a crash leaves', async () => {
  const owner = await newUser();
  const stored = await upload(owner.client, 3);
  expect(stored.status).toBe(201);
  const { id: readyId } = (await stored.json()) as AttachmentRef;
  expect(
    await db.selectFrom('attachments').select('state').where('id', '=', readyId).executeTakeFirst(),
  ).toEqual({ state: 'ready' });

  // The server "crashes" right after writing the bytes: the upload never resumes.
  const blobs = server.app.get<BlobStore>(BLOB_STORE);
  const put = blobs.put.bind(blobs);
  let release = (): void => undefined;
  const crashed = new Promise<void>((resolve) => (release = resolve));
  let written: { key: string; row: unknown } | null = null;
  blobs.put = async (key, data) => {
    if (!key.startsWith(`attachments/${owner.id}/`)) return put(key, data);
    const id = key.split('/')[2] ?? '';
    const row = await db
      .selectFrom('attachments')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    await put(key, data);
    written = { key, row };
    await crashed;
  };
  try {
    const interrupted = upload(owner.client, 5);
    await vi.waitFor(() => {
      expect(written).not.toBeNull();
    });
    const { key, row } = written as unknown as { key: string; row: unknown };
    const id = key.split('/')[2] ?? '';
    expect(row).toMatchObject({ id, owner_id: owner.id, state: 'pending', size: 5 });

    // A fresh pending upload is not swept: its bytes may still be on their way.
    const retention = server.app.get(AttachmentRetentionService);
    await retention.sweep();
    expect(
      await db.selectFrom('attachments').select('state').where('id', '=', id).executeTakeFirst(),
    ).toEqual({ state: 'pending' });

    await db
      .updateTable('attachments')
      .set({ created_at: sql<Date>`now() - interval '11 minutes'` })
      .where('id', '=', id)
      .execute();
    await retention.sweep();
    expect(
      await db.selectFrom('attachments').select('id').where('id', '=', id).executeTakeFirst(),
    ).toBeUndefined();
    await vi.waitFor(
      async () => {
        expect(await blobs.get(key)).toBeNull();
      },
      { timeout: 10_000 },
    );
    // The ready upload of the same owner is kept.
    expect(await blobs.get(`attachments/${owner.id}/${readyId}`)).not.toBeNull();

    // When the late upload resumes, it finds its row gone and fails without keeping the bytes.
    release();
    expect((await interrupted).status).toBe(500);
    expect(await blobs.get(key)).toBeNull();
    expect(
      await db.selectFrom('attachments').select('id').where('id', '=', id).executeTakeFirst(),
    ).toBeUndefined();
  } finally {
    release();
    blobs.put = put;
  }
});

it('deletes attachments no prompt used after the delay, used ones later, and those of deleted users', async () => {
  const owner = await newUser();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const response = await upload(owner.client, 7);
    expect(response.status).toBe(201);
    ids.push(((await response.json()) as AttachmentRef).id);
  }
  const [unused = '', used = '', fresh = ''] = ids;
  const keyOf = (id: string): string => `attachments/${owner.id}/${id}`;
  const blobs = server.app.get<BlobStore>(BLOB_STORE);
  const held = async (): Promise<string[]> =>
    (
      await db
        .selectFrom('attachments')
        .select('id')
        .where('owner_id', '=', owner.id)
        .orderBy('id')
        .execute()
    ).map(({ id }) => id);

  const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'retention',
  });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner.client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([], [...RUNNER_CAPABILITIES]);
  await runner.nextCommand('session.attach');
  const command = await owner.client.json<CommandAccepted>(
    'POST',
    `/api/sessions/${session.id}/prompts`,
    { text: 'use it', attachmentIds: [used] },
  );
  expect(await runner.nextCommand('session.prompt')).toMatchObject({
    commandId: command.commandId,
  });

  // Two uploads are 7 hours old: past the default delay of unused ones (6 hours).
  await db
    .updateTable('attachments')
    .set({ created_at: sql<Date>`now() - interval '7 hours'` })
    .where('id', 'in', [unused, used])
    .execute();
  const retention = server.app.get(AttachmentRetentionService);
  await retention.sweep();
  expect(await held()).toEqual([used, fresh].sort());
  await vi.waitFor(
    async () => {
      expect(await blobs.get(keyOf(unused))).toBeNull();
    },
    {
      timeout: 10_000,
    },
  );
  expect(await blobs.get(keyOf(used))).not.toBeNull();
  expect(await blobs.get(keyOf(fresh))).not.toBeNull();

  // A used one goes 7 days (the default) after its last use, here through the scheduled job.
  await db
    .updateTable('attachments')
    .set({ referenced_at: sql<Date>`now() - interval '8 days'` })
    .where('id', '=', used)
    .execute();
  await server.app.get(JobsService).send('attachments.retain', {});
  await vi.waitFor(
    async () => {
      expect(await held()).toEqual([fresh]);
    },
    { timeout: 10_000 },
  );
  await vi.waitFor(
    async () => {
      expect(await blobs.get(keyOf(used))).toBeNull();
    },
    {
      timeout: 10_000,
    },
  );

  // A deleted user's attachments go with the user, and their bytes after them.
  const gone = await newUser();
  const response = await upload(gone.client, 9);
  expect(response.status).toBe(201);
  const { id } = (await response.json()) as AttachmentRef;
  expect(await blobs.get(`attachments/${gone.id}/${id}`)).not.toBeNull();
  await db.deleteFrom('users').where('id', '=', gone.id).execute();
  expect(
    await db.selectFrom('attachments').select('id').where('id', '=', id).executeTakeFirst(),
  ).toBeUndefined();
  await vi.waitFor(
    async () => {
      expect(await blobs.get(`attachments/${gone.id}/${id}`)).toBeNull();
    },
    {
      timeout: 10_000,
    },
  );
});
