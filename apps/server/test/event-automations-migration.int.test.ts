// Migration 0032-event-automations on automations and runs made before it:
// every session a run created gets its chain (the automation that created
// it), schedules keep working, and `down` removes event automations and
// restores the one-active-run index.
import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterAll, expect, it } from 'vitest';
import { createDatabase, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as migration from '../src/db/migrations/0032-event-automations.js';
import { createTestDatabase } from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let db: Db | undefined;

afterAll(async () => {
  await db?.destroy();
  await database?.drop();
});

it('gives existing automation sessions their chain, and goes down and up again', async () => {
  database = await createTestDatabase();
  db = createDatabase(database.url, 2);
  const migrations = await migrationProvider.getMigrations();
  const earlier = Object.fromEntries(
    Object.entries(migrations).filter(([name]) => name < '0032-event-automations'),
  );
  const prior = new Migrator({ db, provider: { getMigrations: () => Promise.resolve(earlier) } });
  expect((await prior.migrateToLatest()).error).toBeUndefined();
  const raw = db as unknown as Kysely<unknown>;

  const ownerId = randomUUID();
  const projectId = randomUUID();
  const automationId = randomUUID();
  await sql`insert into users (id, email, password_hash)
    values (${ownerId}, 'event-migration@example.com', 'x')`.execute(db);
  await sql`insert into projects
    (id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial)
    values (${projectId}, ${ownerId}, 'events', 'https://example.com/a.git', 'main',
      'orch', '#7b61ff', 'e')`.execute(db);
  await sql`insert into automations (id, project_id, name, cron, time_zone, prompt, agent, enabled)
    values (${automationId}, ${projectId}, 'Nightly', '0 6 * * *', 'UTC', 'Go', '{}', true)`.execute(
    db,
  );
  const sessions = [randomUUID(), randomUUID()];
  for (const id of sessions) {
    await sql`insert into sessions (id, owner_id, name, driver, status, project_id, role)
      values (${id}, ${ownerId}, ${`run-${id.slice(0, 8)}`}, 'fake', 'ready', ${projectId}, 'worker')`.execute(
      db,
    );
  }
  // The first session has two runs: the oldest created it.
  const runs = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  for (const [index, sessionId] of [sessions[0], sessions[0], sessions[1], null].entries()) {
    await sql`insert into automation_runs
      (id, automation_id, trigger, scheduled_for, started_at, session_id, status, finished_at)
      values (${runs[index]}, ${automationId}, 'schedule', now(), now(), ${sessionId ?? null},
        'succeeded', now())`.execute(db);
  }

  await migration.up(raw);
  const origins = await db
    .selectFrom('automation_sessions')
    .select(['session_id', 'automation_id', 'run_id', 'chain'])
    .execute();
  expect(origins).toHaveLength(2);
  expect(origins).toEqual(
    expect.arrayContaining([
      {
        session_id: sessions[0],
        automation_id: automationId,
        run_id: runs[0],
        chain: [automationId],
      },
      {
        session_id: sessions[1],
        automation_id: automationId,
        run_id: runs[2],
        chain: [automationId],
      },
    ]),
  );
  const scheduled = await db
    .selectFrom('automations')
    .select(['cron', 'time_zone', 'event_trigger', 'recent_event_starts'])
    .where('id', '=', automationId)
    .executeTakeFirstOrThrow();
  expect(scheduled).toEqual({
    cron: '0 6 * * *',
    time_zone: 'UTC',
    event_trigger: null,
    recent_event_starts: [],
  });
  expect(
    (
      await db
        .selectFrom('automation_runs')
        .select(['event_id', 'event', 'chain'])
        .where('id', '=', runs[0] ?? '')
        .executeTakeFirstOrThrow()
    ).chain,
  ).toEqual([]);

  // A definition has one trigger, and an event run names its event.
  await expect(
    sql`update automations set event_trigger = '{"events":["ci.failed"]}' where id = ${automationId}`.execute(
      db,
    ),
  ).rejects.toThrow(/automations_one_trigger/);
  await expect(
    sql`update automation_runs set trigger = 'event' where id = ${runs[0]}`.execute(db),
  ).rejects.toThrow(/automation_runs_event/);

  // Down: event automations and runs go, schedules stay.
  const eventAutomationId = randomUUID();
  await sql`insert into automations (id, project_id, name, event_trigger, prompt, agent, enabled)
    values (${eventAutomationId}, ${projectId}, 'On CI', '{"events":["ci.failed"]}', 'Fix', '{}', true)`.execute(
    db,
  );
  await migration.down(raw);
  const { rows } = await sql<{ id: string }>`select id from automations order by name`.execute(db);
  expect(rows.map((row) => row.id)).toEqual([automationId]);
  await migration.up(raw);
  expect(await db.selectFrom('automation_sessions').select('session_id').execute()).toHaveLength(2);
});
