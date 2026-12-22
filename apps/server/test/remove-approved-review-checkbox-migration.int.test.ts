// The migration that removes the project option "Require an approved
// review": the agent's automatic merges follow the approvals to merge like
// every other merge, so a project that had the option on in `auto` gets at
// least 1 approval to merge, and nothing else changes.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabase, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

const NAME = '0998-remove-approved-review-checkbox';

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

  // The option itself is gone everywhere.
  expect(await settingsOf(autonomous)).toEqual({ merges: { agentMerges: 'auto' } });
  expect(await settingsOf(asks)).toEqual({ merges: { agentMerges: 'ask' } });
  expect(await settingsOf(off)).toEqual({ merges: { agentMerges: 'off' } });
  expect(await settingsOf(untouched)).toEqual({ shareOrchestratorSandbox: false });
  expect(await settingsOf(empty)).toEqual({});
  expect(await settingsOf(broken)).toEqual({ merges: 'broken' });
});
