import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores expiring resource grants and the accounts that have redeemed them.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table share_links (
      id uuid primary key,
      session_id uuid references sessions on delete cascade,
      project_id uuid references projects on delete cascade,
      token_hash text not null unique check (length(token_hash) = 64),
      role text not null check (role in ('watch', 'write')),
      scope text not null check (scope in ('organization', 'instance')),
      expires_at timestamptz,
      created_at timestamptz not null default statement_timestamp(),
      created_by uuid references users on delete set null,
      revoked_at timestamptz,
      revoked_by uuid references users on delete set null,
      check (num_nonnulls(session_id, project_id) = 1),
      check (project_id is null or role = 'watch')
    );
    create index share_links_session on share_links (session_id) where session_id is not null;
    create index share_links_project on share_links (project_id) where project_id is not null;
    create table share_link_redemptions (
      link_id uuid not null references share_links on delete cascade,
      user_id uuid not null references users on delete cascade,
      first_used_at timestamptz not null default statement_timestamp(),
      last_used_at timestamptz not null default statement_timestamp(),
      primary key (link_id, user_id)
    );
    create index share_link_redemptions_user on share_link_redemptions (user_id);
  `.execute(db);
}

/**
 * Removes share links and their redemptions.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('share_link_redemptions').execute();
  await db.schema.dropTable('share_links').execute();
}
