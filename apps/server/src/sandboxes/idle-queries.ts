import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import { SANDBOX_SLEEP_CAPABILITY } from '@app/protocol';

/**
 * Finds single-session sandboxes whose durable activity and open work permit sleep.
 *
 * @param db - Database or the transaction holding the lifecycle and runner token locks.
 * @param defaultMinutes - Installation timeout, in minutes.
 * @param sandboxId - When present, rechecks a single locked candidate.
 * @returns Candidate sandbox and session ids.
 */
export async function idleCandidates(db: DbOrTx, defaultMinutes: number, sandboxId?: string) {
  const result = await sql<{ sandboxId: string; sessionId: string }>`
    select b.id as "sandboxId", s.id as "sessionId"
    from sandboxes b
    join sessions s on s.sandbox_id = b.id
    left join projects p on p.id = s.project_id
    cross join lateral (
      select coalesce((p.settings->>'sandboxIdleStopMinutes')::double precision, ${defaultMinutes}) minutes
    ) policy
    cross join lateral (
      select statement_timestamp() - policy.minutes * interval '1 minute' as deadline
    ) idle
    where b.status = 'running' and b.runner_connected
      and ${SANDBOX_SLEEP_CAPABILITY} = any(b.runner_capabilities)
      and b.volume_ref is not null and s.status = 'ready'
      and policy.minutes > 0
      and (b.idle_stream_until is null or b.idle_stream_until <= statement_timestamp())
      and (${sandboxId ?? null}::uuid is null or b.id = ${sandboxId ?? null}::uuid)
      and (b.idle_activity_at is null or b.idle_activity_at <= idle.deadline)
      and s.updated_at <= idle.deadline
      and not exists (
        select 1 from runner_commands c where c.sandbox_id = b.id and c.created_at > idle.deadline
      )
      and not exists (
        select 1 from sessions other where other.sandbox_id = b.id and other.id <> s.id
          and other.status not in ('stopped', 'crashed', 'failed')
      )
      and not exists (
        select 1 from runner_commands c where c.sandbox_id = b.id and c.status = 'pending'
      )
      and not exists (
        select 1 from resource_requests r where r.sandbox_id = b.id and r.state in ('pending', 'applying')
      )
      and not exists (
        select 1 from runner_commands c where c.sandbox_id = b.id and c.kind = 'session.detach'
      )
      and not exists (
        select 1 from session_events started
        where started.session_id = s.id and started.type = 'script.started'
          -- The same boundaries as runningScripts in the protocol.
          and started.seq > coalesce((
            select max(boundary.seq) from session_events boundary
            where boundary.session_id = s.id and boundary.type in (
              'session.recovering', 'session.detached', 'session.stopped',
              'session.crashed', 'session.failed'
            )
          ), 0)
          and not exists (
            select 1 from session_events finished
            where finished.session_id = s.id and finished.type = 'script.finished'
              and finished.seq > started.seq
              and finished.payload->>'runId' = started.payload->>'runId'
          )
      )
  `.execute(db);
  return result.rows;
}

/**
 * Checks whether the fenced runner committed its final, ordered sleep event.
 *
 * @param db - Database or locked transaction.
 * @param commandId - Current sleep attempt.
 * @returns Whether the event was committed.
 */
export async function sleepConfirmed(db: DbOrTx, commandId: string): Promise<boolean> {
  const event = await db
    .selectFrom('runner_commands as command')
    .innerJoin('session_events as event', 'event.session_id', 'command.session_id')
    .select('event.seq')
    .where('command.id', '=', commandId)
    .where('event.type', '=', 'session.sleeping')
    .where(sql<string>`event.payload->>'commandId'`, '=', commandId)
    .executeTakeFirst();
  return event !== undefined;
}
