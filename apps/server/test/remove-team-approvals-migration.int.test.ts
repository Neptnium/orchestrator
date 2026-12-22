// The migration that removes the approvals to merge per team: each project
// keeps the number its teams asked of it as its own number, so no project
// needs fewer approvals after the upgrade, then the policy field goes.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import pg from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabase, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

const NAME = '0944-remove-team-approvals';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
let organizationId: string;
let ownerId: string;

/** Runs the migrations before the removal (`upTo` excluded), or through it. */
async function migrate(through: boolean): Promise<void> {
  const migrations = await migrationProvider.getMigrations();
  expect(Object.keys(migrations)).toContain(NAME);
  const wanted = Object.fromEntries(
    Object.entries(migrations).filter(([name]) => (through ? name <= NAME : name < NAME)),
  );
  const migrator = new Migrator({ db, provider: { getMigrations: () => Promise.resolve(wanted) } });
  expect((await migrator.migrateToLatest()).error).toBeUndefined();
}

beforeEach(async () => {
  database = await createTestDatabase();
  db = createDatabase(database.url);
  await migrate(false);
  organizationId = randomUUID();
  ownerId = randomUUID();
});

afterEach(async () => {
  await db.destroy();
  await database.drop();
});

async function organization(policy: unknown): Promise<void> {
  await sql`insert into organizations (id, name, slug, is_default, policy)
    values (${organizationId}, 'Acme', 'acme', true, ${JSON.stringify(policy)}::jsonb)`.execute(db);
  await sql`insert into users (id, email, password_hash, current_organization_id)
    values (${ownerId}, 'team-approvals@example.com', 'x', ${organizationId})`.execute(db);
}

async function team(name: string): Promise<string> {
  const id = randomUUID();
  await sql`insert into teams (id, organization_id, name)
    values (${id}, ${organizationId}, ${name})`.execute(db);
  return id;
}

async function project(name: string, settings: unknown, teams: string[]): Promise<string> {
  const id = randomUUID();
  await sql`insert into projects
    (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial,
      settings)
    values (${id}, ${organizationId}, ${ownerId}, ${name}, ${`https://example.com/${name}.git`},
      'main', 'orch', '#7b61ff', 'p', ${JSON.stringify(settings)}::jsonb)`.execute(db);
  for (const teamId of teams) {
    await sql`insert into project_team_grants (project_id, team_id, organization_id)
      values (${id}, ${teamId}, ${organizationId})`.execute(db);
  }
  return id;
}

const settingsOf = async (id: string) =>
  (
    await sql<{ settings: Record<string, unknown> }>`
      select settings from projects where id = ${id}`.execute(db)
  ).rows[0]?.settings;

const policy = async () =>
  (
    await sql<{ policy: Record<string, unknown> }>`
      select policy from organizations where id = ${organizationId}`.execute(db)
  ).rows[0]?.policy;

it('gives each project the highest number of its teams, and drops the policy field', async () => {
  const red = await (async () => {
    await organization({});
    return team('Red');
  })();
  const blue = await team('Blue');
  const quiet = await team('Quiet');
  const lone = await team('Lone');
  await sql`update organizations set policy = ${JSON.stringify({
    allowedAgents: ['fake'],
    approvalsToMerge: 1,
    teamApprovalsToMerge: { [red]: 3, [blue]: 2, [lone]: 5 },
  })}::jsonb where id = ${organizationId}`.execute(db);

  // Never saved its merge settings; two teams with a number.
  const both = await project('both', { shareOrchestratorSandbox: true }, [red, blue]);
  // Asks for more than its team already.
  const stricter = await project('stricter', { merges: { approvalsToMerge: 4 } }, [blue]);
  // Asks for less than its team; its other merge settings must stay.
  const looser = await project(
    'looser',
    { merges: { approvalsToMerge: 1, agentMerges: 'ask', defaultMethod: 'rebase' } },
    [blue, quiet],
  );
  // A team without a number, and no team at all.
  const unnumbered = await project('unnumbered', { merges: { agentMerges: 'auto' } }, [quiet]);
  const alone = await project('alone', {}, []);

  // What every merge needed before: the organization, the teams, the project.
  const teamNumbers: Record<string, number> = { [red]: 3, [blue]: 2, [lone]: 5 };
  const granted: Record<string, string[]> = {
    [both]: [red, blue],
    [stricter]: [blue],
    [looser]: [blue, quiet],
    [unnumbered]: [quiet],
    [alone]: [],
  };
  const own = async (id: string) => {
    const merges = (await settingsOf(id))?.merges as { approvalsToMerge?: number } | undefined;
    return merges?.approvalsToMerge ?? 0;
  };
  const before: Record<string, number> = {};
  for (const [id, teams] of Object.entries(granted)) {
    before[id] = Math.max(1, await own(id), ...teams.map((teamId) => teamNumbers[teamId] ?? 0));
  }

  await migrate(true);

  expect(await policy()).toEqual({ allowedAgents: ['fake'], approvalsToMerge: 1 });
  expect(await settingsOf(both)).toEqual({
    shareOrchestratorSandbox: true,
    merges: { approvalsToMerge: 3 },
  });
  expect(await settingsOf(stricter)).toEqual({ merges: { approvalsToMerge: 4 } });
  expect(await settingsOf(looser)).toEqual({
    merges: { approvalsToMerge: 2, agentMerges: 'ask', defaultMethod: 'rebase' },
  });
  expect(await settingsOf(unnumbered)).toEqual({ merges: { agentMerges: 'auto' } });
  expect(await settingsOf(alone)).toEqual({});

  // No project needs fewer approvals than before, and none needs more.
  for (const id of Object.keys(granted)) {
    expect(Math.max(1, await own(id))).toBe(before[id]);
  }
});

it('ignores what is not a number of approvals, and caps a number above the most a project takes', async () => {
  await organization({});
  const odd = await team('Odd');
  const high = await team('High');
  const negative = await team('Negative');
  await sql`update organizations set policy = ${JSON.stringify({
    teamApprovalsToMerge: { [odd]: 'many', [high]: 42, [negative]: -2 },
  })}::jsonb where id = ${organizationId}`.execute(db);
  const first = await project('first', {}, [odd, negative]);
  const second = await project('second', { merges: 'broken' }, [high]);

  await migrate(true);

  expect(await policy()).toEqual({});
  expect(await settingsOf(first)).toEqual({});
  expect(await settingsOf(second)).toEqual({ merges: { approvalsToMerge: 10 } });
});

it('leaves an organization without team numbers, and its projects, as they are', async () => {
  await organization({ approvalsToMerge: 2, teamApprovalsToMerge: 'broken' });
  const red = await team('Red');
  const only = await project('only', { merges: { approvalsToMerge: 1 } }, [red]);

  await migrate(true);

  expect(await policy()).toEqual({ approvalsToMerge: 2 });
  expect(await settingsOf(only)).toEqual({ merges: { approvalsToMerge: 1 } });
});

it('refuses a team number saved after it ran, as a server of the previous version would, and takes its ordinary saves', async () => {
  await organization({ approvalsToMerge: 1 });
  const red = await team('Red');
  await migrate(true);
  const save = (policy: unknown) =>
    sql`update organizations set policy = ${JSON.stringify(policy)}::jsonb
      where id = ${organizationId}`.execute(db);

  // A number for a team: refused, so the save fails where it would be ignored.
  await expect(save({ approvalsToMerge: 1, teamApprovalsToMerge: { [red]: 3 } })).rejects.toThrow(
    /organizations_policy_team_approvals_check/,
  );
  expect(await policy()).toEqual({ approvalsToMerge: 1 });

  // What that server writes when no team has a number: no field, or an empty one.
  await save({ approvalsToMerge: 2, allowedAgents: ['fake'] });
  expect(await policy()).toEqual({ approvalsToMerge: 2, allowedAgents: ['fake'] });
  await save({ approvalsToMerge: 2, teamApprovalsToMerge: {} });
  expect(await policy()).toEqual({ approvalsToMerge: 2, teamApprovalsToMerge: {} });
});

it('waits for a policy save that is not committed yet, and gives its number to the projects', async () => {
  await organization({});
  const red = await team('Red');
  await sql`update organizations set policy = ${JSON.stringify({
    teamApprovalsToMerge: { [red]: 1 },
  })}::jsonb where id = ${organizationId}`.execute(db);
  const granted = await project('granted', {}, [red]);

  // A server of the previous version is saving a higher number for the team:
  // its transaction holds the organization's row and has not committed.
  const saving = new pg.Client({ connectionString: database.url });
  await saving.connect();
  let migrated = false;
  try {
    await saving.query('begin');
    await saving.query('update organizations set policy = $1::jsonb where id = $2', [
      JSON.stringify({ teamApprovalsToMerge: { [red]: 4 } }),
      organizationId,
    ]);
    const migration = migrate(true).then(() => {
      migrated = true;
    });
    // The migration does not read the policy behind that save's back: it waits.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(migrated).toBe(false);
    await saving.query('commit');
    await migration;
  } finally {
    await saving.query('rollback').catch(() => undefined);
    await saving.end();
  }
  expect(migrated).toBe(true);
  // The number that save committed is the one the project keeps.
  expect(await settingsOf(granted)).toEqual({ merges: { approvalsToMerge: 4 } });
  expect(await policy()).toEqual({});
});
