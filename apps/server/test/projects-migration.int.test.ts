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
import { createDatabase, type Db, MIGRATIONS, migrateToLatest } from '../src/db/database.js';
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

it('backfills the activity of existing sessions, which keep working', async () => {
  // Every migration that sorts before this one (its number changes at merge time).
  const name = Object.entries(MIGRATIONS).find(([, m]) => m === projectsMigration)?.[0] ?? '';
  expect(name).not.toBe('');
  const earlier = Object.fromEntries(Object.entries(MIGRATIONS).filter(([key]) => key < name));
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
  const cases: { status: string; events: OldEvent[]; activity: string }[] = [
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
    { status: 'stopping', events: [created, readyEvent], activity: 'stopping' },
    {
      status: 'stopped',
      events: [created, readyEvent, ['session.stopped', { reason: 'user' }]],
      activity: 'stopped',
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

  const remaining = Object.keys(MIGRATIONS)
    .filter((key) => key >= name)
    .sort();
  expect(await migrateToLatest(db)).toEqual(remaining);
  const rows = await db
    .selectFrom('sessions')
    .select([
      'id',
      'activity',
      'last_activity_at',
      'updated_at',
      'history_bytes',
      'role',
      'project_id',
      'automation',
    ])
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
    expect(row?.automation).toEqual(SESSION_AUTOMATION_OFF);
    expect(row?.history_bytes).toBe(bytesById.get(ids[index] ?? '') ?? '0');
  }

  // The server starts on the migrated database and serves the old sessions.
  config = testConfig(database.url);
  server = await startTestServer(config, new StubSandboxProvider());
  const api = new ApiClient(server.url);
  expect((await api.login()).status).toBe(200);
  const listed = await api.json<SessionSummary[]>('GET', '/api/sessions?projectId=none');
  expect(new Map(listed.map((s) => [s.id, s.activity]))).toEqual(
    new Map(ids.map((id, index) => [id, cases[index]?.activity])),
  );
  const patched = await api.json<SessionSummary>('PATCH', `/api/sessions/${ids[2] ?? ''}`, {
    pinned: true,
  });
  expect(patched.pinnedAt).not.toBeNull();
  expect(patched.automation).toEqual(SESSION_AUTOMATION_OFF);
});
