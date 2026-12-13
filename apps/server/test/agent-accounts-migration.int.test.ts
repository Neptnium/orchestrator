import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { expect, it } from 'vitest';
import { resolveSessionAgentAccount } from '../src/agent-accounts/agent-account-access.js';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import * as migration from '../src/db/migrations/0957-agent-accounts.js';
import { createTestDatabase } from './harness.js';

it('preserves a legacy personal account and its session selection outside the current organization', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  const raw = db as unknown as Kysely<unknown>;
  try {
    await migrateToLatest(db);
    await migration.down(raw);
    const user = randomUUID();
    const current = randomUUID();
    const other = randomUUID();
    const project = randomUUID();
    const account = randomUUID();
    const session = randomUUID();
    await db
      .insertInto('organizations')
      .values([
        { id: current, name: 'Current organization', slug: 'current' },
        { id: other, name: 'Another organization', slug: 'another' },
      ])
      .execute();
    await db
      .insertInto('users')
      .values({
        id: user,
        email: 'legacy-account@example.test',
        password_hash: 'fixture',
        current_organization_id: current,
      })
      .execute();
    await db
      .insertInto('organization_members')
      .values([
        { user_id: user, organization_id: current, role: 'owner' },
        { user_id: user, organization_id: other, role: 'owner' },
      ])
      .execute();
    await db
      .insertInto('projects')
      .values({
        id: project,
        owner_id: user,
        organization_id: other,
        name: 'Another project',
        repo_url: 'https://example.test/team/repo.git',
        default_branch: 'main',
        branch_prefix: 'agents',
        color: '#000000',
        initial: 'A',
      })
      .execute();
    await sql`insert into agent_accounts (id, user_id, agent, kind, label, signed_in, is_default)
      values (${account}, ${user}, 'codex', 'cli_login', 'Legacy login', true, true)`.execute(raw);
    await db
      .insertInto('sessions')
      .values({
        id: session,
        owner_id: user,
        project_id: project,
        name: 'Legacy session',
        driver: 'codex',
        status: 'ready',
      })
      .execute();

    await migration.up(raw);
    const saved = await db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', session)
      .executeTakeFirstOrThrow();
    expect(await resolveSessionAgentAccount(db, saved)).toMatchObject({
      scope: { organizationId: other, userId: user },
      selected: true,
      account: { id: account, organization_id: null, signed_in: true },
    });
    expect(await db.selectFrom('agent_account_defaults').selectAll().execute()).toEqual([
      { user_id: user, agent: 'codex', account_id: account },
    ]);
  } finally {
    await db.destroy();
    await database.drop();
  }
});
