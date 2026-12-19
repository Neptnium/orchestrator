import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores a member's dismissal of the Home funnel.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table user_onboarding (
      user_id uuid not null references users on delete cascade,
      organization_id uuid not null references organizations on delete cascade,
      dismissed_at timestamptz not null default now(),
      primary key (user_id, organization_id)
    )
  `.execute(db);
}

/**
 * Removes stored onboarding dismissals.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('user_onboarding').execute();
}
