import { sql } from 'kysely';
import { DEFAULT_MIGRATION_TABLE, Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as agentInstructions from '../src/db/migrations/0904-agent-instructions.js';
import { createTestDatabase } from './harness.js';

const oldName = '0902-agent-instructions';
const profile = '0903-user-profile';
const newName = '0904-agent-instructions';

it.each([
  { state: 'A (0903 only)', applied: false },
  { state: 'B (0902 then 0903)', applied: true },
])('repairs migration history in state $state', async ({ applied }) => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    const migrations = await migrationProvider.getMigrations();
    const prior = Object.fromEntries(
      Object.entries(migrations).filter(([name]) => name <= profile),
    );
    if (applied) prior[oldName] = agentInstructions;
    const migrator = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(prior) },
    });
    expect((await migrator.migrateToLatest()).error).toBeUndefined();

    const history = async () =>
      (
        await sql<{ name: string; timestamp: string }>`
          select name, timestamp from ${sql.table(DEFAULT_MIGRATION_TABLE)} order by timestamp, name
        `.execute(db)
      ).rows;
    const before = await history();
    expect(before.slice(-3).map(({ name }) => name)).toEqual(
      applied
        ? ['0061-agent-host', oldName, profile]
        : ['0060-shared-sandboxes', '0061-agent-host', profile],
    );

    const later = Object.keys(migrations).filter((name) => name > newName);
    const results = await Promise.all([migrateToLatest(db), migrateToLatest(db)]);
    expect(results.flat()).toEqual(applied ? later : [newName, ...later]);

    const after = await history();
    const retained = before.filter(({ name }) => name !== oldName);
    expect(after.slice(0, retained.length)).toEqual(retained);
    expect(after.slice(retained.length).map(({ name }) => name)).toEqual([newName, ...later]);
    if (applied) {
      expect(Date.parse(after[retained.length]?.timestamp ?? '')).toBeGreaterThan(
        Date.parse(before.at(-1)?.timestamp ?? ''),
      );
    }

    const { rows: columns } = await sql`
      select table_name, data_type, is_nullable, column_default from information_schema.columns
      where table_schema = current_schema() and column_name = 'agent_instructions'
      order by table_name
    `.execute(db);
    expect(columns).toEqual(
      ['organizations', 'sessions'].map((table_name) => ({
        table_name,
        data_type: 'text',
        is_nullable: 'NO',
        column_default: "''::text",
      })),
    );

    expect(await migrateToLatest(db)).toEqual([]);
    expect(await history()).toEqual(after);
  } finally {
    await db.destroy();
    await database.drop();
  }
});
