import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Remembers what the runner of each configured sandbox image announced at
 * its last hello, replacing `ORCH_ORCHESTRATOR_PROMPT_RUNNER_IMAGES`: the
 * server checks it before it starts a worker whose first prompt comes from
 * an orchestrator. One row per image reference: the union of what its
 * runners announced, so a capability seen once stays (a rebuilt tag can
 * have older containers still running, whose hellos must not erase it).
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table runner_image_capabilities (
      image text primary key check (length(image) between 1 and 1024),
      capabilities text[] not null,
      announced_at timestamptz not null default now()
    )
  `.execute(db);
}

/**
 * Drops the table.
 * @param db - Database to migrate.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('runner_image_capabilities').execute();
}
