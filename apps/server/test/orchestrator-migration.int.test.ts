// Migration 0012-orchestrator on a database written before it: nothing
// refused a second orchestrator session per project then.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { OrchestratorHomeSchema } from '@app/protocol';
import { type Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterAll, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import type { AppConfig } from '../src/config/config.js';
import { createDatabase, type Db, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as orchestratorMigration from '../src/db/migrations/0012-orchestrator.js';
import * as permanentMigration from '../src/db/migrations/0033-permanent-orchestrator.js';
import { ORCHESTRATOR_SESSION_INDEX } from '../src/orchestrator/orchestrator-session.js';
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
let pool: Db | undefined;
let server: RunningServer | undefined;
let config: AppConfig | undefined;

afterAll(async () => {
  await server?.close();
  await pool?.destroy();
  await database?.drop();
  if (config !== undefined) await rm(config.blob.dir, { recursive: true, force: true });
});

it('keeps the newest live orchestrator session of a project and archives the others', async () => {
  // Every migration that sorts before this one (its number changes at merge time).
  const migrations = await migrationProvider.getMigrations();
  const name = Object.entries(migrations).find(([, m]) => m === orchestratorMigration)?.[0] ?? '';
  expect(name).not.toBe('');
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
  database = await createTestDatabase();
  const db = createDatabase(database.url, 2);
  pool = db;
  // The migration's own functions take the untyped handle the migrator gives them.
  const untyped = db as unknown as Kysely<unknown>;
  const before = new Migrator({ db, provider: { getMigrations: () => Promise.resolve(earlier) } });
  expect((await before.migrateToLatest()).error).toBeUndefined();

  const owner = randomUUID();
  const someoneElse = randomUUID();
  await sql`insert into users (id, email, password_hash) values
    (${owner}, ${ADMIN_EMAIL}, ${await hashPassword(ADMIN_PASSWORD)}),
    (${someoneElse}, 'else@example.com', 'x')`.execute(db);
  const project = async (ownerId: string): Promise<string> => {
    const id = randomUUID();
    await sql`insert into projects
      (id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial)
      values (${id}, ${ownerId}, ${`p-${id.slice(0, 8)}`}, 'https://example.com/a.git', 'main',
        'orch', '#7b61ff', 'p')`.execute(db);
    return id;
  };
  let minute = 0;
  const session = async (
    ownerId: string,
    projectId: string | null,
    fields: { role?: string; status?: string; archived?: boolean } = {},
  ): Promise<string> => {
    const id = randomUUID();
    // Created one minute apart, in call order.
    const createdAt = new Date(Date.UTC(2026, 11, 1, 10, minute++)).toISOString();
    await sql`insert into sessions
      (id, owner_id, name, driver, status, project_id, role, archived_at, created_at, updated_at)
      values (${id}, ${ownerId}, 'lead', 'fake', ${fields.status ?? 'ready'}, ${projectId},
        ${fields.role ?? 'orchestrator'}, ${fields.archived === true ? createdAt : null},
        ${createdAt}, ${createdAt})`.execute(db);
    return id;
  };

  const crowded = await project(owner);
  const alreadyArchived = await session(owner, crowded, { archived: true });
  const oldest = await session(owner, crowded);
  const stopping = await session(owner, crowded, { status: 'stopping' });
  const ended = await session(owner, crowded, { status: 'stopped' });
  const worker = await session(owner, crowded, { role: 'worker' });
  const newest = await session(owner, crowded, { status: 'provisioning' });
  const crashed = await session(owner, crowded, { status: 'crashed' });
  const single = await session(owner, await project(owner));
  const theirs = await session(someoneElse, await project(someoneElse));
  // Sessions outside a project are never "the orchestrator of a project".
  const loose = [await session(owner, null), await session(owner, null)];
  const stoppedProject = await project(owner);
  const olderStopped = await session(owner, stoppedProject, { status: 'stopped' });
  const newestStopped = await session(owner, stoppedProject, { status: 'stopped' });

  const remaining = Object.keys(migrations)
    .filter((key) => key >= name)
    .sort();
  expect(await migrateToLatest(db)).toEqual(remaining);
  expect(
    await db
      .selectFrom('sessions')
      .select('runner_stream_redacted')
      .where('id', '=', worker)
      .executeTakeFirstOrThrow(),
  ).toEqual({ runner_stream_redacted: false });

  const rows = await db.selectFrom('sessions').select(['id', 'archived_at', 'status']).execute();
  const archived = new Set(rows.filter((row) => row.archived_at !== null).map((row) => row.id));
  expect(archived).toEqual(
    new Set([alreadyArchived, oldest, stopping, ended, crashed, olderStopped]),
  );
  const statusOf = new Map(rows.map((row) => [row.id, row.status]));
  // Archiving does not stop them.
  expect(statusOf.get(oldest)).toBe('ready');
  expect(statusOf.get(stopping)).toBe('stopping');
  for (const id of [newest, worker, single, theirs, newestStopped, ...loose]) {
    expect(archived.has(id), id).toBe(false);
  }

  // From now on the database refuses a second one, and only a second one.
  const violation = await session(owner, crowded).then(
    () => null,
    (error: unknown) => error as { code?: string; constraint?: string },
  );
  expect(violation).toMatchObject({ code: '23505', constraint: ORCHESTRATOR_SESSION_INDEX });
  await expect(session(owner, crowded, { status: 'stopped' })).rejects.toMatchObject({
    code: '23505',
  });
  await session(owner, crowded, { archived: true });
  await session(owner, crowded, { role: 'worker' });
  await session(owner, crowded, { role: 'reviewer' });
  await session(owner, null);
  // A stopped conversation still occupies the slot. The rollback restores the old rule.
  await sql`update sessions set status = 'failed' where id = ${newest}`.execute(db);
  await expect(session(owner, crowded)).rejects.toMatchObject({ code: '23505' });
  await permanentMigration.down(untyped);
  const next = await session(owner, crowded);

  // The tables exist, and go with their session.
  await sql`insert into orchestrator_requests (session_id, request_id, op, request_digest, result)
    values (${next}, ${randomUUID()}, 'stop_worker', 'digest', '{}')`.execute(db);
  await sql`insert into orchestrator_worker_cursors (worker_session_id, checked_seq, status, activity)
    values (${worker}, 3, 'ready', 'idle')`.execute(db);
  await sql`delete from sessions where id in (${next}, ${worker})`.execute(db);
  const left = await sql<{ requests: string; cursors: string }>`select
    (select count(*) from orchestrator_requests) as requests,
    (select count(*) from orchestrator_worker_cursors) as cursors`.execute(db);
  expect(left.rows[0]).toEqual({ requests: '0', cursors: '0' });

  // Down and up again, on a database that already satisfies the rule.
  await orchestratorMigration.down(untyped);
  await session(owner, crowded);
  await session(owner, crowded);
  await orchestratorMigration.up(untyped);
  const live = await sql<{ count: string }>`select count(*) as count from sessions
    where project_id = ${crowded} and role = 'orchestrator' and archived_at is null
      and status not in ('stopped', 'crashed', 'failed')`.execute(db);
  expect(live.rows[0]?.count).toBe('1');
  await permanentMigration.up(untyped);

  // The server starts on the migrated database and finds the project's session.
  config = testConfig(database.url);
  server = await startTestServer(config, new StubSandboxProvider());
  const api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  const home = OrchestratorHomeSchema.parse(
    await api.json('GET', `/api/projects/${crowded}/orchestrator`),
  );
  expect(home.session).toMatchObject({ role: 'orchestrator', archivedAt: null, status: 'ready' });
});
