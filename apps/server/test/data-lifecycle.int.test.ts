import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import {
  artifactBlobKey,
  AuditEventSchema,
  DataDownloadSchema,
  DataExportSchema,
  DataSettingsSchema,
  SessionDetailSchema,
  type DataDownload,
  type DataExport,
  type DataSettings,
  type Me,
  type Project,
} from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { userActor } from '../src/audit/audit-record.js';
import { SESSION_COOKIE, insertLoginSession } from '../src/auth/auth.service.js';
import { attachmentBlobKey } from '../src/blob/attachment-blob.js';
import { BLOB_STORE, type BlobStore } from '../src/blob/blob-store.js';
import { DataRetentionWorker } from '../src/data-lifecycle/data-retention.js';
import { createDatabase, DATABASE, type Db, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import type { RunningServer } from '../src/server.js';
import { recordModelRequest } from '../src/usage/usage-model-requests.js';
import {
  ApiClient,
  createTestDatabase,
  startTestServer,
  StubSandboxProvider,
  testConfig,
  waitFor,
} from './harness.js';

let sandboxProvider: StubSandboxProvider;
const accountPath = '/api/auth/me/data';
const old = sql<Date>`now() - interval '30 days'`;
const due = sql<Date>`now() - interval '1 minute'`;
const bytes = Buffer.from('archive fixture bytes');
const sha256 = createHash('sha256').update(bytes).digest('hex');
let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let server: RunningServer;
let closeServer: (() => Promise<void>) | undefined;
let db: Db;
let worker: DataRetentionWorker;
let audit: AuditService;
let blobs: BlobStore;
let owner: ApiClient;
let me: Me;
let blobDir: string | undefined;

beforeEach(async () => {
  sandboxProvider = new StubSandboxProvider();
  database = await createTestDatabase();
  const config = testConfig(database.url, {
    ORCH_AUDIT_RETENTION_DAYS: '14',
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
  });
  blobDir = config.blob.dir;
  server = await startTestServer(config, sandboxProvider);
  closeServer = () => server.close();
  db = server.app.get<Db>(DATABASE);
  worker = server.app.get(DataRetentionWorker);
  audit = server.app.get(AuditService);
  blobs = server.app.get<BlobStore>(BLOB_STORE);
  owner = new ApiClient(server.url);
  expect((await owner.login()).status).toBe(200);
  me = await owner.json('GET', '/api/auth/me');
});

afterEach(async () => {
  await closeServer?.();
  await database?.drop();
  if (blobDir !== undefined) await rm(blobDir, { recursive: true, force: true });
});

async function project() {
  const org = me.currentOrganization;
  if (org == null) throw new Error('Missing fixture organization');
  const result = await owner.json<Project>('POST', '/api/projects', {
    name: 'Lifecycle fixture',
    repoUrl: 'https://example.test/team/repo',
    organizationId: org.id,
  });
  return { org, project: result, path: `/api/organizations/${org.id}/data` };
}

async function newAccount(org: string, role: 'owner' | 'member' = 'member') {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const token = await db.transaction().execute(async (tx) => {
    await tx
      .insertInto('users')
      .values({ id, email, password_hash: null, current_organization_id: org })
      .execute();
    await tx
      .updateTable('organization_members')
      .set({ role })
      .where('user_id', '=', id)
      .where('organization_id', '=', org)
      .execute();
    return insertLoginSession(tx, id, 1);
  });
  const client = new ApiClient(server.url);
  const headers = { cookie: `${SESSION_COOKIE}=${token.token}` };
  return {
    id,
    email,
    request: (method: string, path: string, body?: unknown) =>
      client.request(method, path, body, headers),
  };
}

async function session(projectId: string | null, ownerId = me.id, status = 'stopped') {
  const id = randomUUID();
  const sandboxId = randomUUID();
  await sql`insert into sandboxes (id, owner_id, status, provider, image)
    values (${sandboxId}, ${ownerId}, 'stopped', 'stub', 'fixture')`.execute(db);
  await sql`insert into sessions (id, owner_id, name, driver, status, sandbox_id, project_id, last_activity_at)
    values (${id}, ${ownerId}, 'archive session', 'fake', ${status}, ${sandboxId}, ${projectId}, ${old})`.execute(
    db,
  );
  await sql`insert into session_events (session_id, seq, type, payload, created_at)
    values (${id}, 1, 'user.message', '{"text":"exported event"}', now())`.execute(db);
  return { id, sandboxId };
}

async function attachment(ownerId = me.id) {
  const id = randomUUID();
  const key = attachmentBlobKey(ownerId, id);
  await db
    .insertInto('attachments')
    .values({
      id,
      owner_id: ownerId,
      state: 'ready',
      sha256,
      size: bytes.length,
      name: '../user-provided-name',
      media_type: 'text/plain',
      referenced_at: old,
    })
    .execute();
  await blobs.put(key, bytes);
  return { id, key };
}

async function prompt(s: Awaited<ReturnType<typeof session>>, file: string) {
  const id = randomUUID();
  await db
    .insertInto('runner_commands')
    .values({
      id,
      sandbox_id: s.sandboxId,
      session_id: s.id,
      kind: 'session.prompt',
      command: JSON.stringify({
        kind: 'session.prompt',
        text: 'exported prompt',
        attachments: [{ id: file }],
      }),
    })
    .execute();
  return id;
}

function readArchive(compressed: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(compressed);
  const entries = new Map<string, Buffer>();
  for (let offset = 0; offset < tar.length && tar[offset] !== 0;) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, header.indexOf(0)).toString();
    const size = parseInt(header.toString('ascii', 124, 135), 8);
    entries.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

it('exports scoped sessions, settings and file bytes and spends a signed link only once', async () => {
  const { org, project: p, path } = await project();
  const inScope = await session(p.id);
  const personal = await session(null);
  const file = await attachment();
  const command = await prompt(inScope, file.id);
  const privateValue = 'fixture environment value that must stay private';
  await owner.json('PUT', `/api/projects/${p.id}/environment/PRIVATE_VALUE`, {
    value: privateValue,
  });
  await audit.record({
    action: 'project.update',
    actor: userActor(me),
    target: { kind: 'project', id: p.id },
    organizationId: org.id,
    outcome: 'success',
  });

  const member = await newAccount(org.id);
  expect((await member.request('POST', `${path}/exports`)).status).toBe(403);
  const requested = await owner.json<DataExport>('POST', `${path}/exports`);
  expect(requested.status).toBe('pending');
  await waitFor(
    async () => {
      const settings = await owner.json<DataSettings>('GET', path);
      if (settings.exports[0]?.status === 'failed') throw new Error('archive job failed');
      return settings.exports[0]?.status === 'ready' ? true : undefined;
    },
    'ready archive',
    20_000,
  );
  const link = await owner.json<DataDownload>('POST', `${path}/exports/${requested.id}/link`);
  expect((await owner.request('HEAD', link.url)).status).toBe(405);
  expect((await member.request('GET', link.url)).status).toBe(404);
  expect(
    (await owner.request('GET', link.url.replace(/signature=.*/, 'signature=not-valid'))).status,
  ).toBe(410);
  const responses = await Promise.all([
    owner.request('GET', link.url),
    owner.request('GET', link.url),
  ]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 410]);
  const success = responses.find((response) => response.ok);
  expect(success?.headers.get('cache-control')).toBe('no-store');
  const archive = readArchive(Buffer.from(await success!.arrayBuffer()));
  expect(archive.get(`attachments/${file.id}.bin`)).toEqual(bytes);
  expect(archive.get(`sessions/${inScope.id}/events/1.json`)?.toString()).toContain(
    'exported event',
  );
  expect(archive.get(`sessions/${inScope.id}/prompts/${command}.json`)?.toString()).toContain(
    'exported prompt',
  );
  expect(archive.has(`sessions/${personal.id}/session.json`)).toBe(false);
  expect(archive.has(`projects/${p.id}/settings.json`)).toBe(true);
  expect(archive.get(`projects/${p.id}/environment-names.json`)?.toString()).toContain(
    'PRIVATE_VALUE',
  );
  expect([...archive.values()].some((value) => value.includes(privateValue))).toBe(false);
  expect([...archive.keys()].some((key) => key.startsWith('audit/'))).toBe(true);

  const mine = await owner.json<DataExport>('POST', `${accountPath}/exports`);
  await waitFor(
    async () =>
      (await owner.json<DataSettings>('GET', accountPath)).exports.find(({ id }) => id === mine.id)
        ?.status === 'ready'
        ? true
        : undefined,
    'personal export',
    20_000,
  );
  const expired = await owner.json<DataDownload>('POST', `${accountPath}/exports/${mine.id}/link`);
  await db.updateTable('data_exports').set({ expires_at: due }).where('id', '=', mine.id).execute();
  expect((await owner.request('GET', expired.url)).status).toBe(410);
  await worker.sweep();
  expect(
    await db
      .selectFrom('data_export_chunks')
      .select('seq')
      .where('export_id', '=', mine.id)
      .execute(),
  ).toEqual([]);
});

it('withholds private project data from account archives after access is removed', async () => {
  const { org, project: p } = await project();
  const member = await newAccount(org.id);
  const access = `/api/projects/${p.id}/access`;
  await owner.json('PATCH', access, { visibility: 'private', memberIds: [member.id] });
  const created = await member.request('POST', '/api/sessions', {
    name: 'Private project task',
    projectId: p.id,
  });
  expect(created.status).toBe(201);
  const hidden = SessionDetailSchema.parse(await created.json());
  const exportAccount = async (): Promise<DataExport> => {
    const response = await member.request('POST', `${accountPath}/exports`);
    expect(response.status).toBe(202);
    const requested = DataExportSchema.parse(await response.json());
    await waitFor(
      async () => {
        const settings = DataSettingsSchema.parse(
          await (await member.request('GET', accountPath)).json(),
        );
        const status = settings.exports.find(({ id }) => id === requested.id)?.status;
        if (status === 'failed') throw new Error('archive job failed');
        return status === 'ready' || undefined;
      },
      'account export ready',
      20_000,
    );
    return requested;
  };
  const before = await exportAccount();
  const linkPath = `${accountPath}/exports/${before.id}/link`;
  const link = await member.request('POST', linkPath);
  expect(link.status).toBe(200);
  const { url } = DataDownloadSchema.parse(await link.json());
  await owner.json('PATCH', access, { memberIds: [] });
  expect((await member.request('POST', linkPath)).status).toBe(404);
  expect((await member.request('GET', url)).status).toBe(404);
  const after = await exportAccount();
  expect(after.id).not.toBe(before.id);
  const replacement = await member.request('POST', `${accountPath}/exports/${after.id}/link`);
  const replacementLink = DataDownloadSchema.parse(await replacement.json());
  const download = await member.request('GET', replacementLink.url);
  expect(download.status).toBe(200);
  expect(
    readArchive(Buffer.from(await download.arrayBuffer())).has(
      `sessions/${hidden.id}/session.json`,
    ),
  ).toBe(false);
});

it('redacts another actor’s identity and request origin from a personal archive', async () => {
  const { org } = await project();
  const member = await newAccount(org.id);
  const defaultAccount = randomUUID();
  const otherAccount = randomUUID();
  await db
    .insertInto('agent_accounts')
    .values(
      [defaultAccount, otherAccount].map((id) => ({
        id,
        user_id: member.id,
        agent: 'codex' as const,
        kind: 'cli_login' as const,
        label: 'Archive login',
        sealed: null,
        key_id: null,
        hint: null,
      })),
    )
    .execute();
  await db
    .insertInto('agent_account_defaults')
    .values({ user_id: member.id, agent: 'codex', account_id: defaultAccount })
    .execute();
  const adminUserAgent = 'organization admin fixture browser';
  const selfOrigin = { ip: '192.0.2.14', userAgent: 'member fixture browser' };

  const roleChange = await owner.request(
    'PATCH',
    `/api/organizations/${org.id}/members/${member.id}`,
    { role: 'viewer' },
    { 'user-agent': adminUserAgent },
  );
  expect(roleChange.status).toBe(200);
  expect((await member.request('GET', `/api/audit/events?organizationId=${org.id}`)).status).toBe(
    403,
  );
  const stored = await db
    .selectFrom('audit_events')
    .selectAll()
    .where('action', '=', 'organization.member_role_update')
    .where('target_id', '=', member.id)
    .executeTakeFirstOrThrow();
  expect(stored.actor_user_id).toBe(me.id);
  expect(stored.actor_label).toBe(me.email);
  expect(stored.user_agent).toBe(adminUserAgent);
  expect(stored.ip).not.toBeNull();

  await audit.record({
    action: 'auth.login',
    actor: userActor(member),
    target: { kind: 'user', id: member.id },
    origin: selfOrigin,
    outcome: 'success',
  });
  const queued = await member.request('POST', `${accountPath}/exports`);
  expect(queued.status).toBe(202);
  const { id } = DataExportSchema.parse(await queued.json());
  await waitFor(async () => {
    const response = await member.request('GET', accountPath);
    const settings = DataSettingsSchema.parse(await response.json());
    return settings.exports.find((row) => row.id === id)?.status === 'ready' || undefined;
  }, 'personal archive to be ready');
  const link = await member.request('POST', `${accountPath}/exports/${id}/link`);
  const { url } = DataDownloadSchema.parse(await link.json());
  const download = await member.request('GET', url);
  expect(download.status).toBe(200);
  const archive = readArchive(Buffer.from(await download.arrayBuffer()));
  const exportedAccounts = archive.get('settings/agent-accounts.json')?.toString() ?? '[]';
  const agentAccounts: unknown = JSON.parse(exportedAccounts);
  expect(agentAccounts).toHaveLength(2);
  expect(agentAccounts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: defaultAccount, is_default: true }),
      expect.objectContaining({ id: otherAccount, is_default: false }),
    ]),
  );
  expect(exportedAccounts).not.toContain('"sealed"');
  const events = [...archive].flatMap(([path, value]) =>
    path.startsWith('audit/') ? [AuditEventSchema.parse(JSON.parse(value.toString()))] : [],
  );

  expect(events.find(({ action }) => action === 'organization.member_role_update')).toMatchObject({
    actor: { kind: 'anonymous' },
    target: { kind: 'user', id: member.id },
    ip: null,
    userAgent: null,
  });
  const exportedRoleChange = archive.get(`audit/${stored.id}.json`)?.toString();
  expect(exportedRoleChange).not.toContain(me.id);
  expect(exportedRoleChange).not.toContain(me.email);
  expect(exportedRoleChange).not.toContain(adminUserAgent);
  expect(events.find(({ action }) => action === 'auth.login')).toMatchObject({
    actor: { kind: 'user', userId: member.id, label: member.email },
    ...selfOrigin,
  });
});

it('allows membership edits while an organization archive is reading file bytes', async () => {
  const { org, project: p, path } = await project();
  const member = await newAccount(org.id);
  const s = await session(p.id);
  const file = await attachment();
  await prompt(s, file.id);

  let reading = false;
  let resume: () => void = () => undefined;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const openBlob = blobs.open.bind(blobs);
  const intercept = vi.spyOn(blobs, 'open').mockImplementation(async (key) => {
    if (key === file.key) {
      reading = true;
      await paused;
    }
    return openBlob(key);
  });
  let exportId: string;
  try {
    const requested = await owner.json<DataExport>('POST', `${path}/exports`);
    exportId = requested.id;
    await waitFor(() => reading || undefined, 'archive to start reading its attachment');

    const response = await fetch(`${server.url}/api/organizations/${org.id}/members/${member.id}`, {
      method: 'PATCH',
      headers: { cookie: owner.cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'viewer' }),
      signal: AbortSignal.timeout(3000),
    });
    expect(response.status).toBe(200);
  } finally {
    resume();
    intercept.mockRestore();
  }
  await waitFor(async () => {
    const settings = await owner.json<DataSettings>('GET', path);
    return settings.exports.find(({ id }) => id === exportId)?.status === 'ready' || undefined;
  }, 'the resumed archive to finish');
});

it('preserves an active organization owner while another owner awaits account deletion', async () => {
  const { org } = await project();
  const pending = await newAccount(org.id, 'owner');
  await db
    .updateTable('users')
    .set({ instance_admin: true })
    .where('id', '=', pending.id)
    .execute();
  const members = `/api/organizations/${org.id}/members`;
  expect((await pending.request('PUT', `${accountPath}/deletion`, { confirm: true })).status).toBe(
    204,
  );

  const demote = await pending.request('PATCH', `${members}/${me.id}`, { role: 'member' });
  expect(demote.status).toBe(409);
  expect(await demote.json()).toMatchObject({ code: 'last_owner' });
  await db.updateTable('users').set({ delete_at: due }).where('id', '=', pending.id).execute();
  await worker.sweep();
  expect((await pending.request('GET', '/api/auth/me')).status).toBe(401);
});

it('prunes whole terminal sessions and keeps files until their final reference is gone', async () => {
  const { org, project: p, path } = await project();
  const aged = await session(p.id);
  const stillLive = await session(p.id, me.id, 'ready');
  const file = await attachment();
  await prompt(aged, file.id);
  await prompt(stillLive, file.id);
  const artifact = randomUUID();
  const key = artifactBlobKey(stillLive.id, artifact);
  await db
    .insertInto('artifacts')
    .values({
      id: artifact,
      session_id: stillLive.id,
      request_id: randomUUID(),
      name: 'artifact',
      media_type: 'text/plain',
      size: bytes.length,
      sha256,
      created_at: old,
    })
    .execute();
  await blobs.put(key, bytes);
  await sql`insert into usage_reports (user_id, driver, meters, session_id, reported_at, seq)
    values (${me.id}, 'fake', '[]', ${aged.id}, ${old}, 1)`.execute(db);
  await sql`insert into audit_events (organization_id, occurred_at, actor_kind, action, target_kind, outcome)
    values (${org.id}, now() - interval '5 days', 'system', 'project.update', 'project', 'success')`.execute(
    db,
  );
  const policy = { sessions: 1, attachments: 1, artifacts: 1, usage: 1, audit: 1 };
  // The installation's audit retention (ORCH_AUDIT_RETENTION_DAYS=14, imported)
  // no longer caps the organization's own period.
  await owner.json('PUT', `${path}/retention`, { ...policy, audit: 15 }, [204]);
  await owner.json('PUT', `${path}/retention`, policy, [204]);

  await Promise.all([worker.sweep(), worker.sweep(), audit.prune()]);
  expect(
    await db.selectFrom('session_events').select('seq').where('session_id', '=', aged.id).execute(),
  ).toEqual([]);
  expect(
    await db
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', stillLive.id)
      .execute(),
  ).toEqual([{ seq: 1 }]);
  expect(await blobs.get(file.key)).toEqual(bytes);
  await recordModelRequest(db, {
    userId: me.id,
    sessionId: aged.id,
    accountId: null,
    api: 'anthropic',
    operation: 'messages',
    model: null,
    status: null,
    outcome: 'cancelled',
    inputTokens: null,
    outputTokens: null,
    cacheReadInputTokens: null,
    cacheCreationInputTokens: null,
    startedAt: new Date(),
    finishedAt: new Date(),
  });
  expect(
    await db
      .selectFrom('usage_model_requests')
      .select('id')
      .where('session_id', '=', aged.id)
      .execute(),
  ).toEqual([]);

  expect(
    await db.selectFrom('usage_reports').select('seq').where('session_id', '=', aged.id).execute(),
  ).toEqual([]);
  expect(
    await db
      .selectFrom('audit_events')
      .select('id')
      .where('organization_id', '=', org.id)
      .where('action', '=', 'project.update')
      .execute(),
  ).toEqual([]);
  expect(
    (
      await db
        .selectFrom('artifacts')
        .select('deleted_at')
        .where('id', '=', artifact)
        .executeTakeFirst()
    )?.deleted_at,
  ).toBeInstanceOf(Date);

  await db
    .updateTable('sessions')
    .set({ status: 'stopped' })
    .where('id', '=', stillLive.id)
    .execute();
  await worker.sweep();
  await worker.cleanup();
  await waitFor(
    async () =>
      (await blobs.get(file.key)) === null && (await blobs.get(key)) === null ? true : undefined,
    'physical blobs removed',
  );
  expect(sandboxProvider.removed).toContainEqual({ sandboxId: aged.sandboxId, removeVolume: true });
});

it('cancels account deletion during grace, erases due accounts, and anonymizes audit actors', async () => {
  const { org, project: p, path } = await project();
  const member = await newAccount(org.id);
  const s = await session(p.id, member.id, 'ready');
  const contributorFile = await attachment(member.id);
  const survivor = await session(p.id);
  await prompt(survivor, contributorFile.id);
  const accountId = randomUUID();
  await db
    .insertInto('agent_accounts')
    .values({
      id: accountId,
      user_id: member.id,
      agent: 'codex',
      kind: 'cli_login',
      label: 'fixture',
      sealed: null,
      key_id: null,
      hint: null,
      last_sign_in_at: null,
    })
    .execute();
  await audit.record({
    action: 'session.config_update',
    actor: userActor(member),
    target: { kind: 'session', id: s.id },
    organizationId: org.id,
    outcome: 'success',
    origin: { ip: '192.0.2.1', userAgent: 'fixture' },
  });
  expect((await member.request('PUT', `${accountPath}/deletion`, { confirm: true })).status).toBe(
    204,
  );
  await worker.sweep();
  expect((await member.request('GET', '/api/auth/me')).status).toBe(200);
  expect((await member.request('DELETE', `${accountPath}/deletion`)).status).toBe(204);
  expect((await member.request('PUT', `${accountPath}/deletion`, { confirm: true })).status).toBe(
    204,
  );
  await db.updateTable('users').set({ delete_at: due }).where('id', '=', member.id).execute();
  await worker.sweep();
  await worker.cleanup();
  expect((await member.request('GET', '/api/auth/me')).status).toBe(401);
  expect(sandboxProvider.removedHomes).toContain(accountId);
  expect(await blobs.get(contributorFile.key)).toEqual(bytes);
  expect(
    await db
      .selectFrom('audit_events')
      .select(['actor_kind', 'actor_user_id', 'actor_label', 'ip', 'user_agent', 'target_id'])
      .where('organization_id', '=', org.id)
      .where('action', '=', 'session.config_update')
      .executeTakeFirst(),
  ).toEqual({
    actor_kind: 'anonymous',
    actor_user_id: null,
    actor_label: null,
    ip: null,
    user_agent: null,
    target_id: null,
  });

  for (const method of ['PUT', 'DELETE']) {
    expect(
      (
        await owner.request(
          method,
          `${path}/deletion`,
          method === 'PUT' ? { confirm: true } : undefined,
        )
      ).status,
    ).toBe(404);
  }
  await worker.sweep();
  expect((await owner.request('GET', path)).status).toBe(200);
  expect((await owner.request('GET', `/api/projects/${p.id}`)).status).toBe(200);
  expect(await blobs.get(contributorFile.key)).toEqual(bytes);
});

it('backfills historical attachment references from commands and persisted events during migration', async () => {
  const priorDatabase = await createTestDatabase();
  const prior = createDatabase(priorDatabase.url);
  try {
    const migrator = new Migrator({ db: prior, provider: migrationProvider });
    expect((await migrator.migrateTo('0039-organizations')).error).toBeUndefined();
    const [account, sandbox, history, commandFile, eventFile] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ] as const;
    await sql`insert into users (id, email) values (${account}, 'legacy@example.test')`.execute(
      prior,
    );
    await sql`insert into sandboxes (id, owner_id, status, provider, image)
      values (${sandbox}, ${account}, 'stopped', 'stub', 'fixture')`.execute(prior);
    await sql`insert into sessions (id, owner_id, name, driver, status, sandbox_id)
      values (${history}, ${account}, 'legacy', 'fake', 'stopped', ${sandbox})`.execute(prior);
    await sql`insert into attachments (id, owner_id, name, size, media_type, sha256, state)
      values (${commandFile}, ${account}, 'command', 1, 'text/plain', ${sha256}, 'ready'),
        (${eventFile}, ${account}, 'event', 1, 'text/plain', ${sha256}, 'ready')`.execute(prior);
    await sql`insert into runner_commands (id, sandbox_id, session_id, kind, command)
      values (${randomUUID()}, ${sandbox}, ${history}, 'session.prompt',
        ${JSON.stringify({ attachments: [{ id: commandFile }] })})`.execute(prior);
    await sql`insert into session_events (session_id, seq, type, payload, created_at)
      values (${history}, 1, 'user.message', ${JSON.stringify({ attachments: [{ id: eventFile }] })}, now())`.execute(
      prior,
    );

    expect(await migrateToLatest(prior)).toContain('0046-retention');
    expect(
      (
        await prior
          .selectFrom('session_attachments')
          .select('attachment_id')
          .orderBy('attachment_id')
          .execute()
      ).map(({ attachment_id }) => attachment_id),
    ).toEqual([commandFile, eventFile].sort());
    await expect(
      prior.deleteFrom('attachments').where('id', '=', eventFile).execute(),
    ).rejects.toMatchObject({ code: '23503' });
    await prior.deleteFrom('sessions').where('id', '=', history).execute();
    await prior.deleteFrom('attachments').where('id', '=', eventFile).execute();
    expect(
      await prior
        .selectFrom('blob_deletions')
        .select('prefix')
        .where('prefix', '=', `attachments/${account}/${eventFile}`)
        .execute(),
    ).toHaveLength(1);
  } finally {
    await prior.destroy();
    await priorDatabase.drop();
  }
});
