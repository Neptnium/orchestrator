import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores each organization's kill switch: engaged while `lifted_at` is null.
 * Names are copied so the banner and refusals survive the account's deletion.
 *
 * A wake hold keeps a suspended sandbox asleep after the lift until a
 * command or an access newer than the lift (its cutoff) asks for it, even
 * while its provider cleanup is still pending; `queueWake` enforces it.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    create table organization_kill_switches (
      organization_id uuid primary key references organizations on delete cascade,
      engaged_at timestamptz not null,
      engaged_by uuid references users on delete set null,
      engaged_by_name text not null,
      reason text check (reason is null or length(reason) between 1 and 500),
      lifted_at timestamptz,
      lifted_by uuid references users on delete set null,
      lifted_by_name text,
      settled_at timestamptz,
      check ((lifted_at is null) = (lifted_by_name is null))
    );
    create index organization_kill_switches_engaged
      on organization_kill_switches (organization_id) where lifted_at is null;
    create table kill_switch_wake_holds (
      sandbox_id uuid primary key references sandboxes on delete cascade,
      cutoff timestamptz not null
    );
  `.execute(db);
}

/**
 * Removes the kill switches and their wake holds.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await db.schema.dropTable('kill_switch_wake_holds').execute();
  await db.schema.dropTable('organization_kill_switches').execute();
}
