import { sql, type Kysely } from 'kysely';

/**
 * Stores each session's execution mode and its bounded, leased turn mailbox.
 *
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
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

/**
 * Removes the mailboxes and returns existing sessions to the default mode.
 *
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('agent_host_turns').execute();
  await sql`
    alter table model_gateway_tokens drop constraint hosted_model_token_complete,
      drop column host_turn_id, drop column host_connection_id;
  `.execute(db);
  await db.schema.alterTable('sessions').dropColumn('agent_execution_mode').execute();
}
