import { type Kysely, sql } from 'kysely';

/**
 * Initial schema: users, login sessions, sandboxes, sessions, the session
 * event log and runner commands.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table users (
      id uuid primary key,
      email text not null unique,
      password_hash text not null,
      created_at timestamptz not null default now()
    );

    create table auth_sessions (
      token_hash text primary key,
      user_id uuid not null references users (id) on delete cascade,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null
    );
    create index auth_sessions_user_idx on auth_sessions (user_id);

    create table sandboxes (
      id uuid primary key,
      owner_id uuid not null references users (id),
      status text not null,
      provider text not null,
      image text not null,
      provider_ref text,
      volume_ref text,
      runner_token_hash text unique,
      runner_connected boolean not null default false,
      runner_last_seen_at timestamptz,
      status_reason text,
      exit_code integer,
      oom_killed boolean,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      started_at timestamptz,
      ended_at timestamptz
    );
    create index sandboxes_status_idx on sandboxes (status);

    create table sessions (
      id uuid primary key,
      owner_id uuid not null references users (id),
      sandbox_id uuid references sandboxes (id) on delete set null,
      name text not null,
      driver text not null,
      repo_url text,
      status text not null,
      last_seq integer not null default 0,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      ended_at timestamptz
    );
    create index sessions_owner_created_idx on sessions (owner_id, created_at desc);
    create index sessions_sandbox_idx on sessions (sandbox_id);

    create table session_events (
      session_id uuid not null references sessions (id) on delete cascade,
      seq integer not null check (seq >= 1),
      type text not null,
      payload jsonb not null,
      created_at timestamptz not null,
      primary key (session_id, seq)
    );

    create table runner_commands (
      id uuid primary key,
      position bigserial not null,
      sandbox_id uuid not null references sandboxes (id) on delete cascade,
      session_id uuid not null references sessions (id) on delete cascade,
      kind text not null,
      command jsonb not null,
      status text not null default 'pending',
      error text,
      created_at timestamptz not null default now(),
      acked_at timestamptz
    );
    create index runner_commands_pending_idx on runner_commands (sandbox_id, position)
      where status = 'pending';
  `.execute(db);
}

/**
 * Drops the initial schema.
 *
 * @param db - Database to migrate.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table runner_commands;
    drop table session_events;
    drop table sessions;
    drop table sandboxes;
    drop table auth_sessions;
    drop table users;
  `.execute(db);
}
