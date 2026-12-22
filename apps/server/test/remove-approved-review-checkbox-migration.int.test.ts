// The migration that removes the project option "Require an approved
// review": the agent's automatic merges follow the approvals to merge like
// every other merge, so a project that had the option on in `auto` gets at
// least 1 approval to merge, and nothing else changes.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import pg from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabase, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

const NAME = '0945-remove-approved-review-checkbox';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: Db;
const organizationId = randomUUID();
const ownerId = randomUUID();

/** Runs the migrations before the removal, or through it. */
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
  await sql`insert into organizations (id, name, slug, is_default, policy)
    values (${organizationId}, 'Acme', 'acme', true, '{}'::jsonb)`.execute(db);
  await sql`insert into users (id, email, password_hash, current_organization_id)
    values (${ownerId}, 'approved-review@example.com', 'x', ${organizationId})`.execute(db);
});

afterEach(async () => {
  await db.destroy();
  await database.drop();
});

async function project(name: string, settings: unknown): Promise<string> {
  const id = randomUUID();
  await sql`insert into projects
    (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial,
      settings)
    values (${id}, ${organizationId}, ${ownerId}, ${name}, ${`https://example.com/${name}.git`},
      'main', 'orch', '#7b61ff', 'p', ${JSON.stringify(settings)}::jsonb)`.execute(db);
  return id;
}

const settingsOf = async (id: string) =>
  (
    await sql<{ settings: Record<string, unknown> }>`
      select settings from projects where id = ${id}`.execute(db)
  ).rows[0]?.settings;

it('gives 1 approval to merge to the projects that merged automatically after a review', async () => {
  // In `auto` with the option on: explicitly, and by default (never saved).
  const explicit = await project('explicit', {
    merges: { agentMerges: 'auto', requireApprovedReview: true, defaultMethod: 'rebase' },
  });
  const byDefault = await project('by-default', { merges: { agentMerges: 'auto' } });
  const zero = await project('zero', {
    shareOrchestratorSandbox: true,
    merges: { agentMerges: 'auto', requireApprovedReview: true, approvalsToMerge: 0 },
  });
  // Already asks for more: its number stays.
  const more = await project('more', {
    merges: { agentMerges: 'auto', requireApprovedReview: true, approvalsToMerge: 3 },
  });

  await migrate(true);

  expect(await settingsOf(explicit)).toEqual({
    merges: { agentMerges: 'auto', defaultMethod: 'rebase', approvalsToMerge: 1 },
  });
  expect(await settingsOf(byDefault)).toEqual({
    merges: { agentMerges: 'auto', approvalsToMerge: 1 },
  });
  expect(await settingsOf(zero)).toEqual({
    shareOrchestratorSandbox: true,
    merges: { agentMerges: 'auto', approvalsToMerge: 1 },
  });
  expect(await settingsOf(more)).toEqual({ merges: { agentMerges: 'auto', approvalsToMerge: 3 } });
});

it('changes no number where the agent did not merge automatically after a review', async () => {
  // The option off: the agent merged on its own, and still does.
  const autonomous = await project('autonomous', {
    merges: { agentMerges: 'auto', requireApprovedReview: false },
  });
  // The option on, in a mode where it did nothing.
  const asks = await project('asks', {
    merges: { agentMerges: 'ask', requireApprovedReview: true },
  });
  const off = await project('off', { merges: { agentMerges: 'off', requireApprovedReview: true } });
  // Never saved its merge settings: `off` by default.
  const untouched = await project('untouched', { shareOrchestratorSandbox: false });
  const empty = await project('empty', {});
  const broken = await project('broken', { merges: 'broken' });

  await migrate(true);

  // Where the option was off it is left as it is, for a server of the
  // previous version, which reads its absence as "on"; this version ignores
  // it. Where it was on, it is removed.
  expect(await settingsOf(autonomous)).toEqual({
    merges: { agentMerges: 'auto', requireApprovedReview: false },
  });
  expect(await settingsOf(asks)).toEqual({ merges: { agentMerges: 'ask' } });
  expect(await settingsOf(off)).toEqual({ merges: { agentMerges: 'off' } });
  expect(await settingsOf(untouched)).toEqual({ shareOrchestratorSandbox: false });
  expect(await settingsOf(empty)).toEqual({});
  expect(await settingsOf(broken)).toEqual({ merges: 'broken' });
});

it('refuses, after it ran, the save that would ask for a review this version does not make', async () => {
  const id = await project('later', { merges: { agentMerges: 'off' } });
  await migrate(true);
  const save = (merges: unknown) =>
    sql`update projects set settings = ${JSON.stringify({ merges })}::jsonb
      where id = ${id}`.execute(db);
  const refused = /projects_settings_approved_review_check/;

  // A server of the previous version switching the project to automatic
  // merges with the option on, or ticking it again: its administrator would
  // believe a review is asked for, and this version asks for none.
  await expect(
    save({ agentMerges: 'auto', requireApprovedReview: true, approvalsToMerge: 0 }),
  ).rejects.toThrow(refused);
  await expect(save({ agentMerges: 'auto', requireApprovedReview: true })).rejects.toThrow(refused);
  await expect(
    save({ agentMerges: 'auto', requireApprovedReview: true, approvalsToMerge: 'one' }),
  ).rejects.toThrow(refused);
  expect(await settingsOf(id)).toEqual({ merges: { agentMerges: 'off' } });

  // Its other saves still succeed: the option on with an approval asked for
  // (both versions then wait for a review), the option off, or another mode.
  for (const merges of [
    { agentMerges: 'auto', requireApprovedReview: true, approvalsToMerge: 1 },
    { agentMerges: 'auto', requireApprovedReview: false, approvalsToMerge: 0 },
    { agentMerges: 'ask', requireApprovedReview: true, approvalsToMerge: 0 },
    { agentMerges: 'off', requireApprovedReview: true, approvalsToMerge: 0 },
    // And what this version writes: no option at all.
    { agentMerges: 'auto', approvalsToMerge: 0 },
    { agentMerges: 'auto', defaultMethod: 'squash' },
  ]) {
    await save(merges);
    expect(await settingsOf(id)).toEqual({ merges });
  }
  await sql`update projects set settings = '{}'::jsonb where id = ${id}`.execute(db);
  await sql`update projects set settings = ${JSON.stringify({ merges: 'broken' })}::jsonb
    where id = ${id}`.execute(db);
});

it('waits for a project save that is not committed yet, and keeps the review it asks for', async () => {
  const id = await project('switching', { merges: { agentMerges: 'off' } });
  // A server of the previous version is switching the project to automatic
  // merges, option on: its transaction has not committed.
  const saving = new pg.Client({ connectionString: database.url });
  await saving.connect();
  let migrated = false;
  try {
    await saving.query('begin');
    await saving.query('update projects set settings = $1::jsonb where id = $2', [
      JSON.stringify({
        merges: { agentMerges: 'auto', requireApprovedReview: true, approvalsToMerge: 0 },
      }),
      id,
    ]);
    const migration = migrate(true).then(() => {
      migrated = true;
    });
    // The migration does not read the project behind that save's back: it waits.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(migrated).toBe(false);
    await saving.query('commit');
    await migration;
  } finally {
    await saving.query('rollback').catch(() => undefined);
    await saving.end();
  }
  expect(migrated).toBe(true);
  // The review that save asked for is kept, as one approval to merge.
  expect(await settingsOf(id)).toEqual({ merges: { agentMerges: 'auto', approvalsToMerge: 1 } });
});
