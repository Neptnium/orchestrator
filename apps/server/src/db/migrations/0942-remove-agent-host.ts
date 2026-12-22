import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Removes the agent host execution mode: sessions always run their agent in
 * their sandbox.
 *
 * @remarks
 * - The sessions' `agent_execution_mode` column goes: a session recorded as
 *   `agent_host` runs in its sandbox, where its runner starts its own driver
 *   at the next wake.
 * - The leased turn mailboxes, and the gateway tokens issued to a host
 *   for one of their turns, are deleted.
 * - The mode is stripped from stored project settings and from the
 *   `session.attach` commands still stored for a runner, and the policy field
 *   that limited the modes from organization policies.
 *
 * A session that ran Claude Code on a host (an experimental flag) lives in a
 * sandbox built from the base image, which has no Claude Code: the
 * migration logs how many there are (`docs/upgrade.md` says what to do).
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  const { rows } = await sql<{ count: string }>`
    select count(*)::text as count from sessions
    where agent_execution_mode = 'agent_host' and driver <> 'fake' and ended_at is null
  `.execute(db);
  const hostedAgents = Number(rows[0]?.count ?? 0);
  if (hostedAgents > 0) {
    console.warn(
      'Agent host mode removed: sessions that ran a real agent on a host now wake in a sandbox without it; archive them and start new sessions',
      { sessions: hostedAgents },
    );
  }
  await sql`
    alter table sessions drop column agent_execution_mode;

    drop table agent_host_turns;

    delete from model_gateway_tokens where host_turn_id is not null;
    alter table model_gateway_tokens drop constraint hosted_model_token_complete,
      drop column host_turn_id, drop column host_connection_id;

    update projects set settings = settings - 'agentExecutionMode'
    where settings ? 'agentExecutionMode';

    update runner_commands set command = command - 'agentExecutionMode'
    where command ? 'agentExecutionMode';

    update runner_tokens set scopes = array_remove(scopes, 'agent_host')
    where 'agent_host' = any(scopes);

    update organizations set policy = policy - 'allowedAgentExecutionModes'
    where policy ? 'allowedAgentExecutionModes';
  `.execute(db);
}

/**
 * Recreates the sessions' mode column (every session `in_sandbox`), the
 * empty mailbox table and the token columns, so that an earlier server can
 * start. The removed mode and its stored values do not come back.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    alter table sessions add column agent_execution_mode text not null default 'in_sandbox'
      check (agent_execution_mode in ('in_sandbox', 'agent_host'));

    alter table model_gateway_tokens add column host_turn_id uuid;
    alter table model_gateway_tokens add column host_connection_id uuid;
    alter table model_gateway_tokens add constraint hosted_model_token_complete
      check ((host_turn_id is null) = (host_connection_id is null));

    create table agent_host_turns (
      session_id uuid primary key references sessions(id) on delete cascade,
      turn_id uuid not null,
      sandbox_id uuid not null references sandboxes(id) on delete cascade,
      runner_connection_id uuid not null,
      generation integer not null,
      prompt text not null,
      checkpoint text,
      host_id uuid,
      catalog_ready boolean not null default false,
      queued_at timestamptz not null,
      expires_at timestamptz not null,
      step jsonb,
      answer jsonb
    );

    create index agent_host_connection on agent_host_turns (host_id) where host_id is not null;
    create index agent_host_expiry on agent_host_turns (expires_at);
    create index agent_host_unclaimed on agent_host_turns (queued_at)
      where host_id is null;
  `.execute(db);
}
