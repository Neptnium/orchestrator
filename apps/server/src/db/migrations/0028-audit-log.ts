import { type Kysely, sql } from 'kysely';

/**
 * Adds the audit log (`audit_events`, docs/protocol.md "Audit log"): one row
 * per security-relevant action, append-only.
 *
 * @remarks
 * A trigger refuses every update and truncate, and every delete except in a
 * transaction that set `orch.audit_prune` to `on` (the retention job, which
 * records the pruning in that same transaction). Actor, target and
 * organization ids are plain columns, not foreign keys: an event outlives
 * the account, project or sandbox it names, and organizations do not exist
 * yet. `id` orders the events (the API's cursor); `dedupe_key` lets a noisy
 * action (a refused runner token) be recorded once per window.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table audit_events (
      id bigint generated always as identity primary key,
      occurred_at timestamptz not null default clock_timestamp(),
      organization_id uuid,
      actor_kind text not null
        check (actor_kind in ('user', 'system', 'runner', 'anonymous')),
      actor_user_id uuid,
      actor_sandbox_id uuid,
      actor_session_id uuid,
      actor_label text check (char_length(actor_label) <= 320),
      action text not null check (char_length(action) between 1 and 64),
      target_kind text not null check (char_length(target_kind) between 1 and 64),
      target_id text check (char_length(target_id) between 1 and 200),
      outcome text not null check (outcome in ('success', 'denied', 'failure')),
      ip text check (char_length(ip) <= 64),
      user_agent text check (char_length(user_agent) <= 512),
      metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
      dedupe_key text check (char_length(dedupe_key) <= 256),
      check ((actor_kind = 'user') = (actor_user_id is not null)),
      check (actor_kind = 'runner' or (actor_sandbox_id is null and actor_session_id is null))
    );
    create index audit_events_occurred_at on audit_events (occurred_at);
    create index audit_events_action on audit_events (action, id);
    create index audit_events_target on audit_events (target_kind, target_id, id);
    create index audit_events_actor_user on audit_events (actor_user_id, id)
      where actor_user_id is not null;
    create index audit_events_actor_sandbox on audit_events (actor_sandbox_id, id)
      where actor_sandbox_id is not null;
    create index audit_events_organization on audit_events (organization_id, id)
      where organization_id is not null;
    create index audit_events_dedupe on audit_events (dedupe_key, occurred_at)
      where dedupe_key is not null;
    create function audit_events_append_only() returns trigger
      language plpgsql as $$
      begin
        if tg_op = 'DELETE' and current_setting('orch.audit_prune', true) = 'on' then
          return old;
        end if;
        raise exception 'audit_events is append-only (%)', tg_op
          using errcode = 'insufficient_privilege';
      end
      $$;
    create trigger audit_events_append_only before update or delete on audit_events
      for each row execute function audit_events_append_only();
    create trigger audit_events_no_truncate before truncate on audit_events
      for each statement execute function audit_events_append_only();
  `.execute(db);
}

/**
 * Drops the audit log.
 *
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table audit_events;
    drop function audit_events_append_only();
  `.execute(db);
}
