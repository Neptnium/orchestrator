import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  attachmentPath,
  type AttachmentRef,
  type CommandAccepted,
  RUNNER_CAPABILITIES,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { attachmentBlobKey } from '../src/blob/attachment-blob.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { AttachmentRetentionService } from '../src/jobs/attachment-retention.service.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import type { RunningServer } from '../src/server.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import { SessionsService } from '../src/sessions/sessions.service.js';
import {
  resetInstallationSetting,
  writeInstallationSetting,
} from '../src/settings/installation-settings-store.js';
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
  // Scaled down: a 2 MiB store; per user, 512 KiB and 3 files not used yet,
  // and 640 KiB and 5 files in all.
  config = testConfig(database.url, {
    ORCH_BLOB_MAX_STORE_BYTES: String(2048 * KiB),
    ORCH_ATTACHMENT_MAX_USER_BYTES: String(512 * KiB),
    ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES: String(640 * KiB),
    ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT: '5',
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
  // Every test logs a new user in from the same address: stay under the
  // per-address login limit (10 a minute) by expiring the window first.
  await sql`update login_attempts set expires_at = now() - interval '1 second'`.execute(db);
  expect((await client.login(email, 'attachments-password')).ok).toBe(true);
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

  // The server "crashes" right after writing the bytes, beside the temporary
  // file of a write it interrupted (`LocalDiskBlobStore` writes `<path>.<uuid>.tmp`
  // and renames it): the upload never resumes.
  const blobs = server.app.get<BlobStore>(BLOB_STORE);
  const put = blobs.put.bind(blobs);
  let release = (): void => undefined;
  const crashed = new Promise<void>((resolve) => (release = resolve));
  let written: { key: string; row: unknown; tmp: string } | null = null;
  blobs.put = async (key, data) => {
    if (!key.startsWith(`attachments/${owner.id}/`)) return put(key, data);
    const id = key.split('/')[2] ?? '';
    const row = await db
      .selectFrom('attachments')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    await put(key, data);
    const tmp = join(config.blob.dir, `${key}.${randomUUID()}.tmp`);
    await mkdir(dirname(tmp), { recursive: true });
    await writeFile(tmp, data);
    written = { key, row, tmp };
    await crashed;
  };
  try {
    const interrupted = upload(owner.client, 5);
    await vi.waitFor(() => {
      expect(written).not.toBeNull();
    });
    const { key, row, tmp } = written as unknown as { key: string; row: unknown; tmp: string };
    const id = key.split('/')[2] ?? '';
    expect(row).toMatchObject({ id, owner_id: owner.id, state: 'pending', size: 5 });

    // A prompt cannot name it before its bytes are written.
    const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
      name: 'pending attachment',
    });
    const sandboxId = session.sandboxId ?? '';
    await waitForSandboxStart(owner.client, session.id);
    const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
    runners.push(runner);
    await runner.connect([], [...RUNNER_CAPABILITIES]);
    await runner.nextCommand('session.attach');
    const early = await owner.client.request('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'too early',
      attachmentIds: [id],
    });
    expect(early.status).toBe(409);
    expect(((await early.json()) as { message: string }).message).toMatch(/still uploading/);
    expect(
      await db
        .selectFrom('attachments')
        .select(['state', 'referenced_at'])
        .where('id', '=', id)
        .executeTakeFirst(),
    ).toEqual({ state: 'pending', referenced_at: null });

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
        expect(existsSync(tmp)).toBe(false);
      },
      { timeout: 10_000 },
    );
    // The ready upload of the same owner is kept.
    expect(await blobs.get(attachmentBlobKey(owner.id, readyId))).not.toBeNull();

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

it('deletes unused attachments after the delay and those of deleted users, and keeps used ones by default', async () => {
  const owner = await newUser();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const response = await upload(owner.client, 7);
    expect(response.status).toBe(201);
    ids.push(((await response.json()) as AttachmentRef).id);
  }
  const [unused = '', used = '', fresh = ''] = ids;
  const keyOf = (id: string): string => attachmentBlobKey(owner.id, id);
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

  // A used attachment no longer counts against the quota (3 files here).
  const added = await upload(owner.client, 7);
  expect(added.status).toBe(201);
  const { id: extra } = (await added.json()) as AttachmentRef;
  expect((await upload(owner.client, 7)).status).toBe(409);

  // Two uploads are 7 hours old: past the default delay of unused ones (6 hours).
  await db
    .updateTable('attachments')
    .set({ created_at: sql<Date>`now() - interval '7 hours'` })
    .where('id', 'in', [unused, used])
    .execute();
  const retention = server.app.get(AttachmentRetentionService);
  await retention.sweep();
  expect(await held()).toEqual([used, fresh, extra].sort());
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

  // By default (ORCH_ATTACHMENT_REFERENCED_TTL_HOURS=0) a used one stays, however old its last use.
  await db
    .updateTable('attachments')
    .set({ referenced_at: sql<Date>`now() - interval '400 days'` })
    .where('id', '=', used)
    .execute();
  await retention.sweep();
  expect(await held()).toEqual([used, fresh, extra].sort());
  expect(await blobs.get(keyOf(used))).not.toBeNull();

  // An explicit limit only removes a file once its last session reference is gone.
  // Data › Retention › Installation defaults › Attachments.
  await writeInstallationSetting(db, 'data.attachmentRetentionHours', 24 * 7, owner.id);
  const limited = retention;
  await limited.sweep();
  expect(await held()).toEqual([used, fresh, extra].sort());
  await db.deleteFrom('sessions').where('id', '=', session.id).execute();
  await limited.sweep();
  expect(await held()).toEqual([fresh, extra].sort());
  await vi.waitFor(
    async () => {
      expect(await blobs.get(keyOf(used))).toBeNull();
    },
    { timeout: 10_000 },
  );
  await resetInstallationSetting(db, 'data.attachmentRetentionHours');

  // The scheduled job runs the same sweep.
  await db
    .updateTable('attachments')
    .set({ created_at: sql<Date>`now() - interval '7 hours'` })
    .where('id', '=', extra)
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
      expect(await blobs.get(keyOf(extra))).toBeNull();
    },
    { timeout: 10_000 },
  );

  // A deleted user's attachments go with the user, and their bytes after them.
  const gone = await newUser();
  const response = await upload(gone.client, 9);
  expect(response.status).toBe(201);
  const { id } = (await response.json()) as AttachmentRef;
  expect(await blobs.get(attachmentBlobKey(gone.id, id))).not.toBeNull();
  await db.deleteFrom('users').where('id', '=', gone.id).execute();
  expect(
    await db.selectFrom('attachments').select('id').where('id', '=', id).executeTakeFirst(),
  ).toBeUndefined();
  await vi.waitFor(
    async () => {
      expect(await blobs.get(attachmentBlobKey(gone.id, id))).toBeNull();
    },
    {
      timeout: 10_000,
    },
  );
});

it('uses and deletes attachments stored before the per-attachment directory (flat key)', async () => {
  const owner = await newUser();
  const blobs = server.app.get<BlobStore>(BLOB_STORE);
  const bytes = Buffer.from('old');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // As an upload before this change left them: the row (ready after the
  // migration) and the bytes at `attachments/<owner>/<id>`, a file.
  const [used, unused] = [randomUUID(), randomUUID()];
  const flatKey = (id: string): string => `attachments/${owner.id}/${id}`;
  for (const id of [used, unused]) {
    await db
      .insertInto('attachments')
      .values({
        id,
        owner_id: owner.id,
        name: 'old.txt',
        media_type: 'text/plain',
        size: bytes.length,
        sha256,
        state: 'ready',
      })
      .execute();
    await blobs.put(flatKey(id), bytes);
  }

  // A prompt still names one: it reads only the row.
  const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'old layout',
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
    { text: 'old file', attachmentIds: [used] },
  );
  expect(await runner.nextCommand('session.prompt')).toMatchObject({
    commandId: command.commandId,
    attachments: [{ id: used, name: 'old.txt', size: bytes.length, sha256 }],
  });

  // Retention deletes the flat file: the queued prefix is that path.
  await db
    .updateTable('attachments')
    .set({ created_at: sql<Date>`now() - interval '7 hours'` })
    .where('id', 'in', [used, unused])
    .execute();
  await server.app.get(AttachmentRetentionService).sweep();
  await vi.waitFor(
    async () => {
      expect(await blobs.get(flatKey(unused))).toBeNull();
    },
    { timeout: 10_000 },
  );
  expect(existsSync(join(config.blob.dir, flatKey(unused)))).toBe(false);
  expect(await blobs.get(flatKey(used))).toEqual(bytes);

  // An explicit limit also removes legacy bytes after their last session is gone.
  await db.deleteFrom('sessions').where('id', '=', session.id).execute();
  await db
    .updateTable('attachments')
    .set({ referenced_at: sql<Date>`now() - interval '400 days'` })
    .where('id', '=', used)
    .execute();
  await writeInstallationSetting(db, 'data.attachmentRetentionHours', 24 * 7, owner.id);
  await server.app.get(AttachmentRetentionService).sweep();
  await resetInstallationSetting(db, 'data.attachmentRetentionHours');
  await vi.waitFor(
    async () => {
      expect(await blobs.get(flatKey(used))).toBeNull();
    },
    { timeout: 10_000 },
  );
  expect(
    await db.selectFrom('attachments').select('id').where('owner_id', '=', owner.id).execute(),
  ).toEqual([]);
});

it('bounds the bytes each user keeps, including attachments prompts used', async () => {
  const owner = await newUser();
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const response = await upload(owner.client, 256 * KiB);
    expect(response.status).toBe(201);
    ids.push(((await response.json()) as AttachmentRef).id);
  }
  const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'retained bytes',
  });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner.client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([], [...RUNNER_CAPABILITIES]);
  await runner.nextCommand('session.attach');
  await owner.client.json<CommandAccepted>('POST', `/api/sessions/${session.id}/prompts`, {
    text: 'use both',
    attachmentIds: ids,
  });
  await runner.nextCommand('session.prompt');

  // The used 512 KiB left the draft quota, but still count in the 640 KiB.
  expect((await upload(owner.client, 1)).status).toBe(201);
  const full = await upload(owner.client, 128 * KiB);
  expect(full.status).toBe(409);
  const body = (await full.json()) as { code: string; message: string };
  expect(body.code).toBe('limit_reached');
  expect(body.message).toMatch(/already sent/);
  // The used ones are kept: history stays intact.
  expect(
    await db.selectFrom('attachments').select('id').where('id', 'in', ids).execute(),
  ).toHaveLength(2);
});

it('marks attachments used only with the prompt command that names them', async () => {
  const owner = await newUser();
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const response = await upload(owner.client, 4);
    expect(response.status).toBe(201);
    ids.push(((await response.json()) as AttachmentRef).id);
  }
  const [kept = '', deleted = ''] = ids;
  const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'atomic prompt',
  });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner.client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([], [...RUNNER_CAPABILITIES]);
  await runner.nextCommand('session.attach');
  const usedAt = async (id: string): Promise<Date | null | undefined> =>
    (
      await db
        .selectFrom('attachments')
        .select('referenced_at')
        .where('id', '=', id)
        .executeTakeFirst()
    )?.referenced_at;
  const prompts = async (): Promise<number> =>
    (
      await db
        .selectFrom('runner_commands')
        .select('id')
        .where('session_id', '=', session.id)
        .where('kind', '=', 'session.prompt')
        .execute()
    ).length;

  // Retention deletes one of the two after the prompt read them (the
  // capability check runs in between): the other one must not stay marked used.
  const service = server.app.get(SessionsService);
  const sessions = service as unknown as {
    requireCapability: (...args: unknown[]) => Promise<void>;
  };
  const requireCapability = sessions.requireCapability;
  sessions.requireCapability = async (...args) => {
    await db.deleteFrom('attachments').where('id', '=', deleted).execute();
    await requireCapability.apply(sessions, args);
  };
  try {
    const raced = await owner.client.request('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'two files',
      attachmentIds: [kept, deleted],
    });
    expect(raced.status).toBe(404);
  } finally {
    sessions.requireCapability = requireCapability;
  }
  expect(await usedAt(kept)).toBeNull();
  expect(await prompts()).toBe(0);

  // A command that cannot be queued leaves the attachment unused too.
  const commands = server.app.get(CommandsService);
  const enqueue = commands.enqueue.bind(commands);
  commands.enqueue = () => Promise.reject(new Error('enqueue failed'));
  try {
    const failed = await owner.client.request('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'one file',
      attachmentIds: [kept],
    });
    expect(failed.status).toBe(500);
  } finally {
    commands.enqueue = enqueue;
  }
  expect(await usedAt(kept)).toBeNull();
  expect(await prompts()).toBe(0);

  // The same prompt queued for real marks it used.
  const accepted = await owner.client.json<CommandAccepted>(
    'POST',
    `/api/sessions/${session.id}/prompts`,
    { text: 'one file', attachmentIds: [kept] },
  );
  expect(await runner.nextCommand('session.prompt')).toMatchObject({
    commandId: accepted.commandId,
  });
  expect(await usedAt(kept)).toBeInstanceOf(Date);
});

it('bounds the number of attachments each user keeps, so empty used files cannot pile up', async () => {
  const owner = await newUser();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const response = await upload(owner.client, 0);
    expect(response.status).toBe(201);
    ids.push(((await response.json()) as AttachmentRef).id);
  }
  const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'empty files',
  });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner.client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([], [...RUNNER_CAPABILITIES]);
  await runner.nextCommand('session.attach');
  await owner.client.json<CommandAccepted>('POST', `/api/sessions/${session.id}/prompts`, {
    text: 'three empty files',
    attachmentIds: ids,
  });
  await runner.nextCommand('session.prompt');

  // The 3 used empty files left the draft quota (3 files) and weigh 0 bytes,
  // but still count in the 5 files a user keeps.
  for (let i = 0; i < 2; i++) expect((await upload(owner.client, 0)).status).toBe(201);
  const full = await upload(owner.client, 0);
  expect(full.status).toBe(409);
  const body = (await full.json()) as { code: string; message: string };
  expect(body.code).toBe('limit_reached');
  expect(body.message).toMatch(/5 files .*already sent/);
  expect(
    await db.selectFrom('attachments').select('id').where('owner_id', '=', owner.id).execute(),
  ).toHaveLength(5);
});

it('refuses a prompt with attachments when a stop arrives after its first checks, like send()', async () => {
  const owner = await newUser();
  const response = await upload(owner.client, 4);
  expect(response.status).toBe(201);
  const { id } = (await response.json()) as AttachmentRef;
  const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'stopping',
  });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner.client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([], [...RUNNER_CAPABILITIES]);
  await runner.nextCommand('session.attach');

  // The durable stop intent, as a stop request writes it, lands after the
  // prompt's entry checks (the capability check runs in between).
  const service = server.app.get(SessionsService);
  const sessions = service as unknown as {
    requireCapability: (...args: unknown[]) => Promise<void>;
  };
  const requireCapability = sessions.requireCapability;
  sessions.requireCapability = async (...args) => {
    await server.app.get(CommandsService).enqueue(db, sandboxId, {
      kind: 'session.detach',
      sessionId: session.id,
      reason: 'stop_requested',
    });
    await requireCapability.apply(sessions, args);
  };
  let attached: Response;
  try {
    attached = await owner.client.request('POST', `/api/sessions/${session.id}/prompts`, {
      text: 'with a file',
      attachmentIds: [id],
    });
  } finally {
    sessions.requireCapability = requireCapability;
  }
  expect(attached.status).toBe(409);
  expect(((await attached.json()) as { message: string }).message).toMatch(/stopping/);
  expect(
    await db
      .selectFrom('attachments')
      .select('referenced_at')
      .where('id', '=', id)
      .executeTakeFirst(),
  ).toEqual({ referenced_at: null });
  expect(
    await db
      .selectFrom('runner_commands')
      .select('id')
      .where('session_id', '=', session.id)
      .where('kind', '=', 'session.prompt')
      .execute(),
  ).toEqual([]);
});

it('lets the owner delete an attachment no prompt named, and its bytes, but keeps a named one', async () => {
  const owner = await newUser();
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const response = await upload(owner.client, 5);
    expect(response.status).toBe(201);
    ids.push(((await response.json()) as AttachmentRef).id);
  }
  const [draft = '', named = ''] = ids;
  const blobs = server.app.get<BlobStore>(BLOB_STORE);
  const row = (id: string) =>
    db.selectFrom('attachments').select('id').where('id', '=', id).executeTakeFirst();
  const notFound = { statusCode: 404, error: 'Not Found', code: 'not_found' };

  // Another user cannot tell it exists, let alone delete it.
  const other = await newUser();
  const foreign = await other.client.request('DELETE', attachmentPath(draft));
  expect(foreign.status).toBe(404);
  expect(await foreign.json()).toMatchObject(notFound);
  expect(await row(draft)).toBeDefined();

  const deleted = await owner.client.request('DELETE', attachmentPath(draft));
  expect(deleted.status).toBe(204);
  expect(await deleted.text()).toBe('');
  expect(await row(draft)).toBeUndefined();
  await vi.waitFor(
    async () => {
      expect(await blobs.get(attachmentBlobKey(owner.id, draft))).toBeNull();
    },
    { timeout: 10_000 },
  );
  const again = await owner.client.request('DELETE', attachmentPath(draft));
  expect(again.status).toBe(404);
  expect(await again.json()).toMatchObject(notFound);
  const malformed = await owner.client.request('DELETE', '/api/attachments/not-an-id');
  expect(malformed.status).toBe(404);
  expect(await malformed.json()).toMatchObject(notFound);

  const session = await owner.client.json<SessionDetail>('POST', '/api/sessions', {
    name: 'delete',
  });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(owner.client, session.id);
  const runner = new FakeRunner(server.url, sandboxId, provider.tokenOf(sandboxId));
  runners.push(runner);
  await runner.connect([], [...RUNNER_CAPABILITIES]);
  await runner.nextCommand('session.attach');
  // A prompt cannot name the deleted one.
  const stale = await owner.client.request('POST', `/api/sessions/${session.id}/prompts`, {
    text: 'deleted file',
    attachmentIds: [draft],
  });
  expect(stale.status).toBe(404);
  await owner.client.json<CommandAccepted>('POST', `/api/sessions/${session.id}/prompts`, {
    text: 'named file',
    attachmentIds: [named],
  });
  await runner.nextCommand('session.prompt');

  // Named in a prompt: it stays with the history, and the runner may still fetch it.
  const inUse = await owner.client.request('DELETE', attachmentPath(named));
  expect(inUse.status).toBe(409);
  expect(await inUse.json()).toMatchObject({ statusCode: 409, error: 'Conflict', code: 'in_use' });
  expect(await row(named)).toBeDefined();
  expect(await blobs.get(attachmentBlobKey(owner.id, named))).not.toBeNull();
});
