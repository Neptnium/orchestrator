import { sql, type Kysely } from 'kysely';

/**
 * Partial indexes for the jobs page (`AgentJobsService`): each group reads
 * only the few rows in an active state, newest first. `session_events` gets
 * no index: the queue is read per live session through its primary key.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index sessions_jobs_live_idx on sessions (last_activity_at desc)
      where status in ('running', 'waiting_permission') or activity = 'needs_input';
    create index review_runs_jobs_active_idx on review_runs (requested_at desc)
      where status in ('requested', 'running');
    create index automation_runs_jobs_active_idx
      on automation_runs ((coalesce(started_at, scheduled_for)) desc)
      where status in ('starting', 'running');
  `.execute(db);
}
