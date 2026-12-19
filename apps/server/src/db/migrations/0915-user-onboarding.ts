import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores a member's dismissal and indexes the ownership transfers used by onboarding.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table user_onboarding (
      user_id uuid not null references users on delete cascade,
      organization_id uuid not null references organizations on delete cascade,
      dismissed_at timestamptz not null default now(),
      primary key (user_id, organization_id)
    );
    create index session_events_transfer_starter_idx
      on session_events ((payload->>'fromUserId'), session_id, seq)
      where type = 'session.transferred';
    create index session_events_transfer_order_idx
      on session_events (session_id, seq)
      where type = 'session.transferred';
  `.execute(db);
}

/**
 * Removes stored onboarding dismissals and their session lookup indexes.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    drop index session_events_transfer_order_idx;
    drop index session_events_transfer_starter_idx;
    drop table user_onboarding;
  `.execute(db);
}
