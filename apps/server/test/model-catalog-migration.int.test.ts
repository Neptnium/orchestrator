import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it } from 'vitest';
import { createDatabase, migrateToLatest } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as migration from '../src/db/migrations/0015-model-catalog-per-user.js';
import { createTestDatabase } from './harness.js';

it('retains only legacy catalogs attributable to one owner and clears them on rollback', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    const migrations = await migrationProvider.getMigrations();
    const name = Object.keys(migrations).find((key) => migrations[key] === migration) ?? '';
    expect(name).not.toBe('');
    const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
    const before = new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(earlier) },
    });
    expect((await before.migrateToLatest()).error).toBeUndefined();

    const alice = randomUUID();
    const bob = randomUUID();
    await db
      .insertInto('users')
      .values([
        { id: alice, email: 'legacy-alice@example.com', password_hash: 'fixture' },
        { id: bob, email: 'legacy-bob@example.com', password_hash: 'fixture' },
      ])
      .execute();
    const models = [
      { id: 'legacy-model', label: 'Legacy Model', isDefault: true, supportedEfforts: [] },
    ];
    const report = async (
      ownerId: string,
      sessionDriver: string,
      reportedDriver = sessionDriver,
    ) => {
      const sessionId = randomUUID();
      await db
        .insertInto('sessions')
        .values({
          id: sessionId,
          owner_id: ownerId,
          name: 'legacy',
          driver: sessionDriver,
          status: 'ready',
        })
        .execute();
      await db
        .insertInto('session_events')
        .values({
          session_id: sessionId,
          seq: 1,
          type: 'agent.models',
          payload: JSON.stringify({ driver: reportedDriver, currentModelId: null, models }),
          created_at: new Date().toISOString(),
        })
        .execute();
      return sessionId;
    };

    await report(alice, 'fake');
    await report(alice, 'fake');
    await report(bob, 'fake', 'codex');
    await report(alice, 'codex');
    await report(bob, 'codex');
    const deleted = await report(bob, 'claude-code');
    await db.deleteFrom('sessions').where('id', '=', deleted).execute();
    const json = JSON.stringify(models);
    await sql`insert into driver_model_catalogs (driver, models)
      values ('fake', ${json}::jsonb), ('codex', ${json}::jsonb), ('claude-code', ${json}::jsonb)
    `.execute(db);

    expect(await migrateToLatest(db)).toContain(name);
    expect(await db.selectFrom('driver_model_catalogs').selectAll().execute()).toEqual([
      { driver: 'fake', models, user_id: alice },
    ]);

    await migration.down(db as unknown as Kysely<unknown>);
    const legacy = await sql`select driver, models from driver_model_catalogs`.execute(db);
    expect(legacy.rows).toEqual([]);
  } finally {
    await db.destroy();
    await database.drop();
  }
});

it('applies the final catalog refresh sequence before subsequent migrations', async () => {
  const database = await createTestDatabase();
  const db = createDatabase(database.url);
  try {
    expect(await migrateToLatest(db)).toContain('0935-model-catalog-refresh');
    const migrations = await migrationProvider.getMigrations();
    const next = new Migrator({
      db,
      provider: {
        getMigrations: () =>
          Promise.resolve({
            ...migrations,
            '0936-fixture': {
              up: async () => {
                await sql`select 1`.execute(db);
              },
            },
          }),
      },
      allowUnorderedMigrations: false,
    });
    expect((await next.migrateToLatest()).error).toBeUndefined();
  } finally {
    await db.destroy();
    await database.drop();
  }
});
