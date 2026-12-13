// Migration 0018-attachments-retention on attachments written before it: they
// are ready, those a queued prompt names count as used, and deleting a row
// queues its blob. Its `down` restores the previous table.
import { randomUUID } from 'node:crypto';
import { Migrator } from 'kysely/migration';
import { type Kysely, sql } from 'kysely';
import { afterAll, expect, it } from 'vitest';
import { createDatabase, type Db } from '../src/db/database.js';
import { migrationProvider } from '../src/db/migration-provider.js';
import * as attachmentsMigration from '../src/db/migrations/0018-attachments-retention.js';
import { createTestDatabase } from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let db: Db | undefined;

afterAll(async () => {
  await db?.destroy();
  await database?.drop();
});

const SHA256 = 'a'.repeat(64);

it('backfills existing attachments and queues the blob of each deleted row', async () => {
  database = await createTestDatabase();
  db = createDatabase(database.url, 2);
  const migrator = new Migrator({ db, provider: migrationProvider });
  expect((await migrator.migrateTo('0018-attachments-retention')).error).toBeUndefined();
  const raw = db as unknown as Kysely<unknown>;
  await attachmentsMigration.down(raw);

  const ownerId = randomUUID();
  const sandboxId = randomUUID();
  const sessionId = randomUUID();
  const [used, unused] = [randomUUID(), randomUUID()];
  await sql`insert into users (id, email, password_hash)
    values (${ownerId}, 'attachments-migration@example.com', 'x')`.execute(db);
  await sql`insert into sandboxes (id, owner_id, status, provider, image)
    values (${sandboxId}, ${ownerId}, 'running', 'docker', 'image')`.execute(db);
  await sql`insert into sessions (id, owner_id, name, driver, status, sandbox_id)
    values (${sessionId}, ${ownerId}, 'old', 'fake', 'ready', ${sandboxId})`.execute(db);
  for (const id of [used, unused]) {
    await sql`insert into attachments (id, owner_id, name, media_type, size, sha256)
      values (${id}, ${ownerId}, 'old.txt', 'text/plain', 3, ${SHA256})`.execute(db);
  }
  const ref = { id: used, name: 'old.txt', mediaType: 'text/plain', size: 3, sha256: SHA256 };
  await sql`insert into runner_commands (id, sandbox_id, session_id, kind, command)
    values (${randomUUID()}, ${sandboxId}, ${sessionId}, 'session.prompt', ${JSON.stringify({
      kind: 'session.prompt',
      sessionId,
      text: 'with a file',
      attachments: [ref],
    })})`.execute(db);
  await sql`insert into runner_commands (id, sandbox_id, session_id, kind, command)
    values (${randomUUID()}, ${sandboxId}, ${sessionId}, 'session.prompt', ${JSON.stringify({
      kind: 'session.prompt',
      sessionId,
      text: 'without files',
    })})`.execute(db);

  await attachmentsMigration.up(raw);
  const rows = await db
    .selectFrom('attachments')
    .select(['id', 'state', 'created_at', 'referenced_at'])
    .orderBy('id')
    .execute();
  expect(rows.map(({ id, state }) => ({ id, state }))).toEqual(
    [used, unused].sort().map((id) => ({ id, state: 'ready' })),
  );
  expect(rows.find(({ id }) => id === used)?.referenced_at).toBeInstanceOf(Date);
  expect(rows.find(({ id }) => id === unused)?.referenced_at).toBeNull();

  await db.deleteFrom('attachments').where('id', '=', unused).execute();
  expect(await db.selectFrom('blob_deletions').select('prefix').execute()).toEqual([
    { prefix: `attachments/${ownerId}/${unused}` },
  ]);
});
