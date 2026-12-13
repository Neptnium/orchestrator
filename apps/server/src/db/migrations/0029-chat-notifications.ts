import { type Kysely, sql } from 'kysely';

/**
 * Adds encrypted chat destinations for account defaults and project overrides.
 * Records the permission event addressed by a new runner answer.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table chat_notification_destinations (
      id uuid primary key,
      user_id uuid not null references users (id) on delete cascade,
      project_id uuid references projects (id) on delete cascade,
      provider text not null check (provider in ('slack', 'teams')),
      kind text not null check (kind in ('slack_webhook', 'slack_bot', 'teams_webhook', 'disabled')),
      approvals boolean not null,
      ciphertext bytea,
      key_id text,
      unique nulls not distinct (user_id, project_id, provider),
      check ((kind = 'disabled') = (ciphertext is null)),
      check ((ciphertext is null) = (key_id is null)),
      check (kind <> 'disabled' or project_id is not null),
      check (not approvals or kind in ('slack_webhook', 'slack_bot'))
    );
    alter table runner_commands add column permission_request_seq integer;
    create unique index runner_commands_permission_answer_idx
      on runner_commands (session_id, permission_request_seq)
      where permission_request_seq is not null and status <> 'rejected';
  `.execute(db);
}

/**
 * Removes chat destination configuration and runner answer anchors.
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table runner_commands drop column permission_request_seq;
    drop table chat_notification_destinations;
  `.execute(db);
}
