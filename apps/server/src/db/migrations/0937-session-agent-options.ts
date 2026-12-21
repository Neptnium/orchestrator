import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Adds the agent options of each session (fast mode, Ultracode, auto-compact
 * window), next to its model and effort. Only options that are on are kept,
 * so `{}` (every existing session) means none.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    alter table sessions add column agent_options jsonb not null default '{}'::jsonb;
  `.execute(db);
}

/**
 * Drops the sessions' agent options.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`alter table sessions drop column agent_options;`.execute(db);
}
