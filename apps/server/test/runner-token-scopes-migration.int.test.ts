// Migration 0021-runner-token-scopes on sandboxes provisioned before it: each
// token moves to `runner_tokens` with every scope, current while its sandbox
// accepts runners and superseded once it ended. Its `down` puts the latest
// token back on the sandbox row.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { afterAll, expect, it } from 'vitest';
import { createDatabase, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import { createTestDatabase } from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let db: Db | undefined;

afterAll(async () => {
  await db?.destroy();
  await database?.drop();
});

it('moves each token with every scope and supersedes those of ended sandboxes', async () => {
  database = await createTestDatabase();
  db = createDatabase(database.url, 2);
  const name = '0021-runner-token-scopes';
  const migrations = await migrationProvider.getMigrations();
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < name));
  const before = new Migrator({ db, provider: { getMigrations: () => Promise.resolve(earlier) } });
  expect((await before.migrateToLatest()).error).toBeUndefined();

  const ownerId = randomUUID();
  await sql`insert into users (id, email, password_hash)
    values (${ownerId}, 'token-migration@example.com', 'x')`.execute(db);
  const sandboxes = {
    running: randomUUID(),
    stopping: randomUUID(),
    stopped: randomUUID(),
    crashed: randomUUID(),
    provisioning: randomUUID(),
  };
  for (const [status, id] of Object.entries(sandboxes)) {
    const hash = status === 'provisioning' ? null : `hash-${status}`;
    await sql`insert into sandboxes (id, owner_id, status, provider, image, runner_token_hash)
      values (${id}, ${ownerId}, ${status}, 'docker', 'image', ${hash})`.execute(db);
  }

  const migrator = new Migrator({ db, provider: migrationProvider });
  const up = await migrator.migrateUp();
  expect(up.error).toBeUndefined();
  expect(up.results).toEqual([{ migrationName: name, direction: 'Up', status: 'Success' }]);
  const tokens = await db
    .selectFrom('runner_tokens')
    .select(['token_hash', 'sandbox_id', 'generation', 'scopes'])
    .orderBy('token_hash')
    .execute();
  const every = ['events', 'agent_credential', 'git'];
  expect(tokens).toEqual(
    ['crashed', 'running', 'stopped', 'stopping'].map((status) => ({
      token_hash: `hash-${status}`,
      sandbox_id: sandboxes[status as keyof typeof sandboxes],
      generation: 1,
      scopes: every,
    })),
  );
  const generations = Object.fromEntries(
    (await db.selectFrom('sandboxes').select(['id', 'generation']).execute()).map((row) => [
      row.id,
      row.generation,
    ]),
  );
  expect(generations).toEqual({
    [sandboxes.running]: 1,
    [sandboxes.stopping]: 1,
    [sandboxes.stopped]: 2,
    [sandboxes.crashed]: 2,
    [sandboxes.provisioning]: 0,
  });

  // A newer token of the running sandbox: `down` keeps the latest one.
  await db
    .insertInto('runner_tokens')
    .values({
      token_hash: 'hash-newer',
      sandbox_id: sandboxes.running,
      generation: 2,
      scopes: every,
    })
    .execute();
  const down = await migrator.migrateDown();
  expect(down.error).toBeUndefined();
  expect(down.results).toEqual([{ migrationName: name, direction: 'Down', status: 'Success' }]);
  const { rows } = await sql<{ id: string; runner_token_hash: string | null }>`
    select id, runner_token_hash from sandboxes`.execute(db);
  expect(Object.fromEntries(rows.map((row) => [row.id, row.runner_token_hash]))).toEqual({
    [sandboxes.running]: 'hash-newer',
    [sandboxes.stopping]: 'hash-stopping',
    [sandboxes.stopped]: 'hash-stopped',
    [sandboxes.crashed]: 'hash-crashed',
    [sandboxes.provisioning]: null,
  });
});
