import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

it('backfills historical direct and gateway usage without double-counting and keeps it after source deletion', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    const migrations = await migrationProvider.getMigrations();
    const name = Object.keys(migrations).find((key) => key.endsWith('-budgets'));
    if (name === undefined) throw new Error('Missing budgets migration');
    const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
    const prior = new Migrator({ db, provider: { getMigrations: () => Promise.resolve(earlier) } });
    expect((await prior.migrateToLatest()).error).toBeUndefined();

    const user = randomUUID();
    const org = randomUUID();
    const project = randomUUID();
    const session = randomUUID();
    // Separate statements keep the Postgres fixture parameterized.
    await sql`insert into users (id, email, password_hash) values
      (${user}, 'historical-user@example.test', 'fixture-unused')`.execute(db);
    await sql`insert into organizations (id, name, slug) values
      (${org}, 'Historical', 'historical')`.execute(db);
    await sql`insert into projects (id, organization_id, owner_id, name, repo_url, default_branch, branch_prefix, color, initial)
      values (${project}, ${org}, ${user}, 'History', 'https://example.test/team/history.git', 'main', 'agent', '#000000', 'H')`.execute(
      db,
    );
    await sql`insert into sessions (id, owner_id, project_id, name, driver, status)
      values (${session}, ${user}, ${project}, 'History', 'fake', 'stopped')`.execute(db);
    await sql`insert into session_events (session_id, seq, type, payload, created_at) values
      (${session}, 1, 'turn.started', '{"turnId":"direct"}', '2026-10-11T00:00:00Z'),
      (${session}, 2, 'turn.completed', '{"turnId":"direct","usage":{"inputTokens":17,"outputTokens":5}}', '2026-10-11T00:05:00Z'),
      (${session}, 3, 'turn.started', '{"turnId":"relayed"}', '2026-10-12T00:00:00Z'),
      (${session}, 4, 'turn.completed', '{"turnId":"relayed","usage":{"inputTokens":50,"outputTokens":10}}', '2026-10-12T00:05:00Z')`.execute(
      db,
    );
    await sql`insert into usage_model_requests
      (user_id, session_id, api, operation, outcome, input_tokens, output_tokens, cache_read_input_tokens,
       cache_creation_input_tokens, started_at, finished_at)
      values (${user}, ${session}, 'anthropic', 'messages', 'completed', 30, 10, 15, 5,
       '2026-10-12T00:01:00Z', '2026-10-12T00:02:00Z')`.execute(db);
    expect(await migrateToLatest(db)).toContain(name);
    expect(await migrateToLatest(db)).toEqual([]);

    await db.deleteFrom('usage_model_requests').where('session_id', '=', session).execute();
    await db.deleteFrom('sessions').where('id', '=', session).execute();
    const { rows } = await sql`select day::text, organization_id, project_id, user_id,
      input_tokens::text, output_tokens::text, turns::text, requests::text
      from budget_usage_daily order by day`.execute(db);
    const dimensions = { organization_id: org, project_id: project, user_id: user };
    expect(rows).toEqual([
      {
        day: '2026-10-11',
        ...dimensions,
        input_tokens: '17',
        output_tokens: '5',
        turns: '1',
        requests: '0',
      },
      {
        day: '2026-10-12',
        ...dimensions,
        input_tokens: '50',
        output_tokens: '10',
        turns: '1',
        requests: '1',
      },
    ]);
  } finally {
    await db.destroy();
    await database.drop();
  }
});
