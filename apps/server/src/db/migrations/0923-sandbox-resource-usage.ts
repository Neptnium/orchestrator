import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores the latest cgroup usage sample each sandbox's runner reported
 * (`resources.usage`), one row per sandbox, replaced at each sample.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table sandbox_resource_usage (
      sandbox_id uuid primary key references sandboxes on delete cascade,
      generation integer not null,
      cpu_cores double precision not null check (cpu_cores >= 0),
      memory_bytes bigint not null check (memory_bytes >= 0),
      memory_limit_bytes bigint check (memory_limit_bytes > 0),
      cpu_limit_cores double precision check (cpu_limit_cores > 0),
      sampled_at timestamptz not null default statement_timestamp()
    );
  `.execute(db);
}

/**
 * Removes the usage samples.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('sandbox_resource_usage').execute();
}
