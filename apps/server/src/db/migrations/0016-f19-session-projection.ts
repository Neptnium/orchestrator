import { type EventBody, foldSessionActivity } from '@app/protocol';
import { type Kysely, sql } from 'kysely';

/**
 * Repairs live projections that could diverge under the old stop and permission rules.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const sessions = await sql<{ id: string }>`
    select id from sessions where status in ('running', 'waiting_permission', 'stopping')
  `.execute(db);
  for (const { id } of sessions.rows) {
    const { rows } = await sql<EventBody & { created_at: Date }>`
      select type, created_at,
        case when type in ('agent.error', 'turn.completed', 'permission.requested', 'permission.resolved')
          then payload else '{}'::jsonb end as payload
      from session_events where session_id = ${id} order by seq
    `.execute(db);
    const last = rows.at(-1);
    if (last === undefined) continue;
    const { status, activity } = foldSessionActivity(rows);
    await sql`
      update sessions
      set status = ${status}, activity = ${activity}, last_activity_at = ${last.created_at}
      where id = ${id}
    `.execute(db);
  }
}

/**
 * Leaves the repaired projections in place on rollback. The migration adds no schema.
 * @returns A resolved promise.
 */
export function down(): Promise<void> {
  return Promise.resolve();
}
