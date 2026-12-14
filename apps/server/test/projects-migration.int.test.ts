// Migration 0005-projects on a database written by the previous schema:
// existing sessions keep working, with their activity backfilled from history.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { SESSION_AUTOMATION_OFF, type SessionSummary } from '@app/protocol';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import type { AppConfig } from '../src/config/config.js';
import { createDatabase, type Db, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as projectsMigration from '../src/db/migrations/0005-projects.js';
import type { RunningServer } from '../src/server.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let db: Db | undefined;
let server: RunningServer | undefined;
let config: AppConfig | undefined;

afterAll(async () => {
  await server?.close();
  await db?.destroy();
  await database?.drop();
  if (config !== undefined) await rm(config.blob.dir, { recursive: true, force: true });
});

type OldEvent = [type: string, payload: Record<string, unknown>];

const created: OldEvent = [
  'session.created',
  { name: 'old', repoUrl: null, driver: 'fake', sandboxId: randomUUID() },
];
const readyEvent: OldEvent = [
  'session.ready',
  { workdir: '/data/workspace', driver: 'fake', runnerVersion: 'old' },
];
const turn = (stopReason: string): OldEvent[] => [
  ['turn.started', { turnId: 't1' }],
  ['assistant.delta', { turnId: 't1', messageId: 'm1', text: 'hello' }],
  ['turn.completed', { turnId: 't1', stopReason, usage: null }],
];

it('backfills the activity and repairs old stop and permission projections', async () => {
  // Every migration that sorts before this one (its number changes at merge time).
  const migrations = await migrationProvider.getMigrations();
  const name = Object.entries(migrations).find(([, m]) => m === projectsMigration)?.[0] ?? '';
  expect(name).not.toBe('');
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
  database = await createTestDatabase();
  db = createDatabase(database.url, 2);
  const before = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(earlier) },
  });
  const migrated = await before.migrateToLatest();
  expect(migrated.error).toBeUndefined();

  const ownerId = randomUUID();
  await sql`insert into users (id, email, password_hash)
    values (${ownerId}, ${ADMIN_EMAIL}, ${await hashPassword(ADMIN_PASSWORD)})`.execute(db);
  const cases: {
    status: string;
    events: OldEvent[];
    activity: string;
    repaired?: { status: string; activity: string };
  }[] = [
    { status: 'provisioning', events: [], activity: 'starting' },
    {
      status: 'provisioning',
      events: [
        created,
        ['agent.error', { turnId: null, message: 'no binary', code: null, fatal: true }],
      ],
      activity: 'failed',
    },
    { status: 'ready', events: [created, readyEvent, ...turn('end_turn')], activity: 'idle' },
    { status: 'ready', events: [created, readyEvent, ...turn('error')], activity: 'failed' },
    {
      status: 'running',
      events: [created, readyEvent, ['turn.started', { turnId: 't2' }]],
      activity: 'working',
    },
    // Set by a stop request, without an event.
    {
      status: 'stopping',
      events: [created, readyEvent],
      activity: 'stopping',
      repaired: { status: 'ready', activity: 'idle' },
    },
    {
      status: 'stopped',
      events: [created, readyEvent, ['session.stopped', { reason: 'user' }]],
      activity: 'stopped',
    },
    {
      status: 'running',
      events: [
        created,
        readyEvent,
        ['turn.started', { turnId: 't1' }],
        ...['p1', 'p2'].map((requestId): OldEvent => [
          'permission.requested',
          {
            requestId,
            turnId: 't1',
            toolCallId: null,
            title: 'Run echo',
            description: null,
            options: [{ optionId: 'no', label: 'Deny', kind: 'reject_once' }],
          },
        ]),
        [
          'permission.resolved',
          { requestId: 'p1', turnId: 't1', optionId: 'no', decision: 'deny', source: 'user' },
        ],
      ],
      activity: 'working',
      repaired: { status: 'waiting_permission', activity: 'needs_input' },
    },
  ];
  const ids: string[] = [];
  for (const [index, entry] of cases.entries()) {
    const id = randomUUID();
    ids.push(id);
    const updatedAt = new Date(Date.UTC(2026, 11, 1, 10, index)).toISOString();
    await sql`insert into sessions (id, owner_id, name, driver, status, last_seq, created_at, updated_at)
      values (${id}, ${ownerId}, ${`old ${index.toString()}`}, 'fake', ${entry.status},
        ${entry.events.length}, ${updatedAt}, ${updatedAt})`.execute(db);
    for (const [seq, [type, payload]] of entry.events.entries()) {
      await sql`insert into session_events (session_id, seq, type, payload, created_at)
        values (${id}, ${seq + 1}, ${type}, ${JSON.stringify(payload)}, now())`.execute(db);
    }
  }

  const withProjects = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve({ ...earlier, [name]: projectsMigration }) },
  });
  expect((await withProjects.migrateToLatest()).error).toBeUndefined();
  const rows = await db
    .selectFrom('sessions')
    .select(['id', 'activity', 'last_activity_at', 'updated_at', 'role', 'project_id'])
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const { rows: historySizes } = await sql<{ session_id: string; bytes: string }>`
    select session_id, sum(octet_length(payload::text) + 192) as bytes
    from session_events group by session_id
  `.execute(db);
  const bytesById = new Map(historySizes.map((row) => [row.session_id, row.bytes]));
  for (const [index, entry] of cases.entries()) {
    const row = byId.get(ids[index] ?? '');
    expect(row?.activity, `${entry.status} ${index.toString()}`).toBe(entry.activity);
    expect(row?.last_activity_at.toISOString()).toBe(row?.updated_at.toISOString());
    expect(row).toMatchObject({ role: 'worker', project_id: null });
  }

  const remaining = Object.keys(migrations)
    .filter((key) => key > name)
    .sort();
  const repositoryMigration = '0904-project-repositories';
  const earlierMigrations = Object.fromEntries(
    Object.entries(migrations).filter(([key]) => key < repositoryMigration),
  );
  const beforeRepositories = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(earlierMigrations) },
  });
  expect((await beforeRepositories.migrateToLatest()).error).toBeUndefined();
  const projectId = randomUUID();
  const repoUrl = 'https://example.com/acme/legacy.git';
  const organization = await db
    .selectFrom('organization_members')
    .select('organization_id')
    .where('user_id', '=', ownerId)
    .executeTakeFirstOrThrow();
  await db
    .insertInto('projects')
    .values({
      id: projectId,
      owner_id: ownerId,
      organization_id: organization.organization_id,
      name: 'Existing project',
      repo_url: repoUrl,
      default_branch: 'trunk',
      default_branch_auto: true,
      branch_prefix: 'orch',
      color: '#ffffff',
      initial: 'E',
      archived_at: null,
    })
    .execute();
  await db
    .updateTable('sessions')
    .set({ repo_url: repoUrl })
    .where('id', '=', ids[0] ?? '')
    .execute();
  expect(await migrateToLatest(db)).toEqual(remaining.filter((key) => key >= repositoryMigration));
  const backfilled = await db
    .selectFrom('project_repositories')
    .selectAll()
    .where('project_id', '=', projectId)
    .execute();
  expect(backfilled).toMatchObject([
    {
      connection_id: null,
      repo_url: repoUrl,
      full_name: 'acme/legacy',
      default_branch: 'trunk',
      default_branch_auto: true,
      folder_name: 'legacy',
      is_primary: true,
    },
  ]);
  expect(
    await db
      .selectFrom('sessions')
      .select(['repo_url', 'repository_snapshot'])
      .where('id', '=', ids[0] ?? '')
      .executeTakeFirst(),
  ).toEqual({ repo_url: repoUrl, repository_snapshot: null });
  const withBudgets = await db.selectFrom('sessions').select(['id', 'history_bytes']).execute();
  for (const row of withBudgets) expect(row.history_bytes).toBe(bytesById.get(row.id) ?? '0');

  // The server starts on the migrated database and serves the old sessions.
  config = testConfig(database.url);
  server = await startTestServer(config, new StubSandboxProvider());
  const api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  const listed = await api.json<SessionSummary[]>('GET', '/api/sessions?projectId=none');
  expect(new Map(listed.map((s) => [s.id, { status: s.status, activity: s.activity }]))).toEqual(
    new Map(
      cases.map((entry, index) => [
        ids[index],
        entry.repaired ?? { status: entry.status, activity: entry.activity },
      ]),
    ),
  );
  for (const session of listed) expect(session.automation).toEqual(SESSION_AUTOMATION_OFF);
  const patched = await api.json<SessionSummary>('PATCH', `/api/sessions/${ids[2] ?? ''}`, {
    pinned: true,
  });
  expect(patched.pinnedAt).not.toBeNull();
  expect(patched.automation).toEqual(SESSION_AUTOMATION_OFF);
});
