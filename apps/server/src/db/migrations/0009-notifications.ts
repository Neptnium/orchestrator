import { type Kysely, sql } from 'kysely';

/**
 * Adds the notification centre, its dedupe receipts and Web Push state.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index runner_commands_approval_lookup_idx on runner_commands (session_id, position desc)
      where kind in ('session.attach', 'session.configure');

    create table notification_receipts (
      user_id uuid not null references users(id) on delete cascade,
      type text not null,
      dedupe_key text not null,
      primary key (user_id, type, dedupe_key)
    );

    create table notifications (
      id uuid primary key,
      position bigint generated always as identity,
      user_id uuid not null references users(id) on delete cascade,
      type text not null,
      session_id uuid references sessions(id) on delete set null,
      project_id uuid references projects(id) on delete set null,
      title text not null,
      description text not null,
      context text,
      pull_request_number integer,
      pull_request_url text,
      read_at timestamptz,
      created_at timestamptz not null default clock_timestamp(),
      dedupe_key text not null
    );

    create index notifications_user_position_idx on notifications (user_id, position desc);
    create index notifications_session_idx on notifications (session_id);
    create index notifications_project_idx on notifications (project_id);

    create table push_subscriptions (
      id uuid primary key,
      user_id uuid not null references users(id) on delete cascade,
      endpoint text not null unique,
      p256dh text not null,
      auth text not null,
      revision uuid not null,
      created_at timestamptz not null default now(),
      last_success_at timestamptz,
      failure_count integer not null default 0
    );

    create index push_subscriptions_user_idx on push_subscriptions (user_id);

    create table push_vapid_keys (
      id integer primary key check (id = 1),
      public_key text not null,
      private_key_ciphertext bytea not null
    )
  `.execute(db);
}

/**
 * Removes notification and push state.
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index runner_commands_approval_lookup_idx`.execute(db);
  await sql`drop table push_vapid_keys, push_subscriptions, notifications, notification_receipts`.execute(
    db,
  );
}
