import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Indexes each session's `agent.models` events, so usage accounting reads the
 * model a session's runner last reported with one index probe
 * (`order by seq desc limit 1`) instead of scanning the session's events.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create index session_events_agent_models_idx on session_events (session_id, seq)
      where type = 'agent.models';
  `.execute(db);
}

/**
 * Drops the index of `agent.models` events.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`drop index session_events_agent_models_idx;`.execute(db);
}
