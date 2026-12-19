import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Stores each organization's kill switch: engaged while `lifted_at` is null.
 * Names are copied so the banner and refusals survive the account's deletion.
 *
 * A wake hold keeps the lift's wake cutoff for a sandbox whose provider stop
 * was still running at lift: when that stop clears `provider_ref` on the
 * sleeping row, the trigger turns it `wake_failed` with `updated_at` at the
 * lift, in the same update, so only work newer than the lift wakes it.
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
      generation integer not null,
      cutoff timestamptz not null
    );
    create function apply_kill_switch_wake_hold() returns trigger language plpgsql as $$
    declare
      held_cutoff timestamptz;
    begin
      delete from kill_switch_wake_holds
        where sandbox_id = new.id and generation = old.generation
        returning cutoff into held_cutoff;
      if held_cutoff is not null then
        new.status := 'wake_failed';
        new.status_reason :=
          'Agents were stopped by the kill switch. Open or prompt the session to resume.';
        new.updated_at := held_cutoff;
      end if;
      return new;
    end;
    $$;
    create trigger apply_kill_switch_wake_hold
      before update of provider_ref on sandboxes
      for each row when (
        old.status = 'sleeping' and new.status = 'sleeping'
        and old.provider_ref is not null and new.provider_ref is null
      )
      execute function apply_kill_switch_wake_hold();
  `.execute(db);
}

/**
 * Removes the kill switches, their wake holds and the trigger.
 * @param db - Database in the migration transaction.
 */
export async function down(db: Db): Promise<void> {
  await sql`drop trigger apply_kill_switch_wake_hold on sandboxes`.execute(db);
  await sql`drop function apply_kill_switch_wake_hold()`.execute(db);
  await db.schema.dropTable('kill_switch_wake_holds').execute();
  await db.schema.dropTable('organization_kill_switches').execute();
}
