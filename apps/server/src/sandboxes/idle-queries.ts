import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import { SANDBOX_SLEEP_CAPABILITY } from '@app/protocol';

/**
 * Finds sandboxes whose live sessions are all idle and have no work to deliver.
 *
 * @param db - Database or the transaction holding the lifecycle and runner token locks.
 * @param defaultMinutes - Installation timeout, in minutes.
 * @param sandboxId - When present, rechecks a single locked candidate.
 * @returns Candidate sandboxes and their live session IDs.
 */
export async function idleCandidates(db: DbOrTx, defaultMinutes: number, sandboxId?: string) {
  const result = await sql<{ sandboxId: string; sessionIds: string[] }>`
    select b.id as "sandboxId", array_agg(s.id order by s.id) as "sessionIds"
    from sandboxes b
    join sessions s on s.sandbox_id = b.id and s.status not in ('stopped', 'crashed', 'failed')
    left join projects p on p.id = s.project_id
    cross join lateral (
      select coalesce((p.settings->>'sandboxIdleStopMinutes')::double precision, ${defaultMinutes}) minutes
    ) policy
    cross join lateral (
      select statement_timestamp() - policy.minutes * interval '1 minute' as deadline
    ) idle
    where b.status = 'running' and b.runner_connected
      and ${SANDBOX_SLEEP_CAPABILITY} = any(b.runner_capabilities)
      and b.volume_ref is not null
      and (b.idle_stream_until is null or b.idle_stream_until <= statement_timestamp())
      and (${sandboxId ?? null}::uuid is null or b.id = ${sandboxId ?? null}::uuid)
    group by b.id
    having bool_and(
      s.status = 'ready'
      and policy.minutes > 0
      and (b.idle_activity_at is null or b.idle_activity_at <= idle.deadline)
      and s.updated_at <= idle.deadline
      and not exists (
        select 1 from runner_commands c where c.sandbox_id = b.id and c.created_at > idle.deadline
      )
      and not exists (
        select 1 from runner_commands c where c.sandbox_id = b.id and c.status = 'pending'
      )
      and not exists (
        select 1 from resource_requests r where r.sandbox_id = b.id and r.state in ('pending', 'applying')
      )
      and not exists (
        select 1 from runner_commands c where c.session_id = s.id and c.sandbox_id = b.id
          and c.kind = 'session.detach'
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
    )
  `.execute(db);
  return result.rows;
}

/**
 * Checks the runner's ordered sleep proof for every participant, or one named session.
 *
 * @param db - Database or locked transaction.
 * @param commandId - Current sleep attempt.
 * @param sessionId - Only look for this session's proof, if provided.
 * @returns Whether all requested proofs were committed.
 */
export async function sleepConfirmed(
  db: DbOrTx,
  commandId: string,
  sessionId?: string,
): Promise<boolean> {
  if (sessionId !== undefined) {
    const event = await db
      .selectFrom('session_events')
      .select('seq')
      .where('session_id', '=', sessionId)
      .where('type', '=', 'session.sleeping')
      .where(sql<string>`payload->>'commandId'`, '=', commandId)
      .executeTakeFirst();
    return event !== undefined;
  }
  const { rows } = await sql<{ confirmed: boolean }>`
    select not exists (
      select 1
      from jsonb_array_elements_text(coalesce(
        command.command->'sessionIds',
        jsonb_build_array(command.session_id)
      )) as membership(id)
      where not exists (
        select 1 from session_events event where event.session_id = membership.id::uuid
          and event.type = 'session.sleeping' and event.payload->>'commandId' = command.id::text
      )
    ) as confirmed
    from runner_commands command
    where command.id = ${commandId}
  `.execute(db);
  return rows[0]?.confirmed ?? false;
}
