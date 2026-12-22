import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { type Db, createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { readRunningLimits } from '../src/budgets/budget-accounting.js';
import { createTestDatabase } from './harness.js';

const migration = '0946-running-at-once';

type Limit = number | null;

/** What one organization had before the migration. */
interface Before {
  organization: { sessions: Limit; sandboxes: Limit };
  members: Record<string, { sessions: Limit; sandboxes: Limit }>;
  projects: Record<string, Limit>;
  policy: { perUser?: number; perProject?: number };
}

const lowest = (...values: Limit[]): Limit => {
  const set = values.filter((value): value is number => value !== null);
  return set.length === 0 ? null : Math.min(...set);
};

/**
 * The limit that applied before to one person or project of one
 * organization, as `checkQuotas` resolved it: its organization's budget, its
 * own budget row, and the policy.
 */
function before(org: Before, member: string, project: string) {
  return {
    sessionsTotal: org.organization.sessions,
    sandboxesTotal: org.organization.sandboxes,
    sessionsPerPerson: org.members[member]?.sessions ?? null,
    sandboxesPerPerson: lowest(org.members[member]?.sandboxes ?? null, org.policy.perUser ?? null),
    sandboxesPerProject: lowest(org.projects[project] ?? null, org.policy.perProject ?? null),
  };
}

async function seed(db: Db, organizations: Before[]) {
  const subjects: { org: Before; member: string; project: string }[] = [];
  for (const [index, org] of organizations.entries()) {
    const organizationId = randomUUID();
    const settings = (sessions: Limit, sandboxes: Limit) =>
      JSON.stringify({
        monthlyTokens: 1000,
        monthlyUsd: null,
        softPercent: 80,
        concurrentSessions: sessions,
        concurrentSandboxes: sandboxes,
      });
    await sql`insert into organizations (id, name, slug, is_default, policy)
      values (${organizationId}, ${`Org ${String(index)}`}, ${`org-${String(index)}`},
        ${index === 0}, ${JSON.stringify({ allowedAgents: ['fake'], sandboxConcurrency: org.policy })}::jsonb)`.execute(
      db,
    );
    await sql`insert into budget_limits (organization_id, scope, scope_id, settings)
      values (${organizationId}, 'organization', ${organizationId},
        ${settings(org.organization.sessions, org.organization.sandboxes)}::jsonb)`.execute(db);
    for (const [name, limits] of Object.entries(org.members)) {
      const userId = randomUUID();
      await sql`insert into users (id, email, password_hash, current_organization_id)
        values (${userId}, ${`${name}-${String(index)}@example.com`}, 'x', ${organizationId})`.execute(
        db,
      );
      await sql`insert into organization_members (organization_id, user_id, role)
        values (${organizationId}, ${userId}, 'member') on conflict do nothing`.execute(db);
      await sql`insert into budget_limits (organization_id, scope, scope_id, member_id, settings)
        values (${organizationId}, 'member', ${userId}, ${userId},
          ${settings(limits.sessions, limits.sandboxes)}::jsonb)`.execute(db);
      for (const [project, limit] of Object.entries(org.projects)) {
        const projectId = randomUUID();
        await sql`insert into projects
          (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial)
          values (${projectId}, ${organizationId}, ${userId}, ${`${project}-${name}`},
            'https://example.com/a.git', 'main', 'orch', '#7b61ff', 'p')`.execute(db);
        await sql`insert into budget_limits (organization_id, scope, scope_id, project_id, settings)
          values (${organizationId}, 'project', ${projectId}, ${projectId},
            ${settings(null, limit)}::jsonb)`.execute(db);
        subjects.push({ org, member: name, project });
      }
    }
  }
  return subjects;
}

/** Applies every migration before this one. */
async function migrateBefore(db: Db) {
  const migrations = await migrationProvider.getMigrations();
  const prior = Object.fromEntries(Object.entries(migrations).filter(([name]) => name < migration));
  const migrator = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(prior) },
  });
  expect((await migrator.migrateToLatest()).error).toBeUndefined();
}

it('moves every limit running at once to the settings, the tightest kept, never looser', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    await migrateBefore(db);

    // One organization per installation (organizations_singleton): a tight
    // member and a tight project, policy limits on both sides of the budgets'.
    const organizations: Before[] = [
      {
        organization: { sessions: 12, sandboxes: 6 },
        members: {
          ana: { sessions: 3, sandboxes: 2 },
          ben: { sessions: null, sandboxes: null },
          cyd: { sessions: 5, sandboxes: 4 },
        },
        projects: { web: 4, api: null, ops: 1 },
        policy: { perUser: 5, perProject: 3 },
      },
    ];
    const subjects = await seed(db, organizations);

    await migrateToLatest(db);

    const after = await readRunningLimits(db);
    expect(after).toEqual({
      runningTotal: 6,
      runningPerPerson: 2,
      runningPerProject: 1,
      sessionsTotal: 12,
      sessionsPerPerson: 3,
    });
    // Before = after, or tighter: every subject's limit is at most what it was.
    for (const { org, member, project } of subjects) {
      const was = before(org, member, project);
      const now = {
        sessionsTotal: after.sessionsTotal,
        sandboxesTotal: after.runningTotal,
        sessionsPerPerson: after.sessionsPerPerson,
        sandboxesPerPerson: after.runningPerPerson,
        sandboxesPerProject: after.runningPerProject,
      };
      for (const key of Object.keys(was) as (keyof typeof was)[]) {
        if (was[key] === null) continue;
        expect(now[key], `${member}/${project} ${key}`).not.toBeNull();
        expect(now[key]!, `${member}/${project} ${key}`).toBeLessThanOrEqual(was[key]);
      }
    }
    // Shown as moved at the upgrade.
    const rows = await db
      .selectFrom('installation_settings')
      .select(['key', 'source', 'updated_by'])
      .where('key', 'like', 'sandboxes.%')
      .execute();
    expect(
      rows.every(({ source, updated_by }) => source === 'imported' && updated_by === null),
    ).toBe(true);

    // The legacy values are gone; the budgets keep their tokens.
    const { rows: budgets } = await sql<{ settings: object }>`
      select settings from budget_limits`.execute(db);
    expect(budgets.length).toBeGreaterThan(0);
    for (const { settings } of budgets) {
      expect(settings).not.toHaveProperty('concurrentSessions');
      expect(settings).not.toHaveProperty('concurrentSandboxes');
      expect(settings).toMatchObject({ monthlyTokens: 1000 });
    }
    const policies = await db.selectFrom('organizations').select('policy').execute();
    for (const { policy } of policies) {
      expect(policy).toEqual({ allowedAgents: ['fake'] });
    }

    // A server of the previous version: its default writes pass, a real limit fails.
    const organization = await db
      .selectFrom('organizations')
      .select('id')
      .where('is_default', '=', true)
      .executeTakeFirstOrThrow();
    await sql`update organizations set name = 'Renamed' where id = ${organization.id}`.execute(db);
    await sql`update budget_limits set settings = settings
      || '{"concurrentSessions": null, "concurrentSandboxes": null}'::jsonb
      where scope = 'organization'`.execute(db);
    await sql`update organizations set policy = policy || '{"sandboxConcurrency": {}}'::jsonb
      where id = ${organization.id}`.execute(db);
    await expect(
      sql`update budget_limits set settings = settings || '{"concurrentSandboxes": 2}'::jsonb
        where scope = 'organization'`.execute(db),
    ).rejects.toThrow(/budget_limits_running_at_once_moved/);
    await expect(
      sql`update organizations set policy = policy || '{"sandboxConcurrency": {"perUser": 2}}'::jsonb
        where id = ${organization.id}`.execute(db),
    ).rejects.toThrow(/organizations_running_at_once_moved/);
  } finally {
    await db.destroy();
    await database.drop();
  }
});

it('does not wait for the settings lock that a starting server may hold', async () => {
  // A server whose import waits for the settings lock (or a test holding it)
  // must not keep the migration of another server waiting: the five rows are
  // written without that lock (agents-and-sign-in-settings, T51).
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  const other = createDatabase(database.url);
  try {
    await migrateBefore(db);
    await seed(db, [
      {
        organization: { sessions: 4, sandboxes: 2 },
        members: {},
        projects: {},
        policy: {},
      },
    ]);
    await other.connection().execute(async (connection) => {
      await sql`select pg_advisory_lock(hashtextextended('installation_settings', 0))`.execute(
        connection,
      );
      try {
        await migrateToLatest(db);
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended('installation_settings', 0))`.execute(
          connection,
        );
      }
    });
    expect(await readRunningLimits(db)).toMatchObject({ runningTotal: 2, sessionsTotal: 4 });
  } finally {
    await other.destroy();
    await db.destroy();
    await database.drop();
  }
});

it('gives up after a bounded wait on a table lock, and migrates once it is free', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  const other = createDatabase(database.url);
  try {
    await migrateBefore(db);
    await seed(db, [
      {
        organization: { sessions: null, sandboxes: 3 },
        members: {},
        projects: {},
        policy: {},
      },
    ]);
    const started = Date.now();
    await other.transaction().execute(async (tx) => {
      await sql`select id from organizations for update`.execute(tx);
      await expect(migrateToLatest(db)).rejects.toThrow(
        /Migration 0946-running-at-once failed: .*lock timeout/,
      );
    });
    expect(Date.now() - started).toBeLessThan(20_000);
    await migrateToLatest(db);
    expect(await readRunningLimits(db)).toMatchObject({ runningTotal: 3 });
  } finally {
    await other.destroy();
    await db.destroy();
    await database.drop();
  }
});
