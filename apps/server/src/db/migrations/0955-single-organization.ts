import { DEFAULT_ORGANIZATION_NAME, DEFAULT_ORGANIZATION_SLUG } from '@app/protocol';
import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Consolidates existing organizations and enforces membership at account creation.
 *
 * @remarks
 * Organization configuration discarded by this migration can only be recovered
 * from a backup. This migration intentionally has no down function.
 *
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`lock table organizations in access exclusive mode`.execute(db);

  await sql`
    insert into organizations (id, name, slug, is_default)
    select gen_random_uuid(), ${DEFAULT_ORGANIZATION_NAME}, ${DEFAULT_ORGANIZATION_SLUG}, true
    where not exists (select 1 from organizations) and exists (select 1 from users)
  `.execute(db);

  const survivor = await db
    .selectFrom('organizations')
    .select('id')
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();

  if (survivor !== undefined) await consolidate(db, survivor.id);

  await sql`
    alter table organizations alter column is_default set default true;
    alter table organizations add constraint organizations_singleton check (is_default);
    -- The existing unique index on is_default now covers every row.

    create function prevent_organization_deletion() returns trigger language plpgsql as $$
    begin
      raise exception 'The deployment organization cannot be deleted' using errcode = '23514';
    end;
    $$;
    create trigger prevent_organization_deletion before delete on organizations
      for each row execute function prevent_organization_deletion();

    alter table users alter column current_organization_id set not null;
    alter table users add constraint users_organization_membership_fkey
      foreign key (current_organization_id, id)
      references organization_members (organization_id, user_id)
      deferrable initially deferred;

    create function set_account_organization() returns trigger language plpgsql as $$
    begin
      if new.current_organization_id is null then
        new.current_organization_id := (select id from organizations);
      end if;
      return new;
    end;
    $$;
    create trigger set_account_organization before insert on users
      for each row execute function set_account_organization();

    create function enroll_account() returns trigger language plpgsql as $$
    begin
      insert into organization_members (organization_id, user_id, role)
      values (new.current_organization_id, new.id, 'member');
      return null;
    end;
    $$;
    create trigger enroll_account after insert on users
      for each row execute function enroll_account();
  `.execute(db);
}

async function consolidate(db: Db, id: string): Promise<void> {
  await sql`
    insert into organization_members (organization_id, user_id, role, created_at)
    select ${sql.lit(id)}, users.id,
      case max(case m.role when 'owner' then 4 when 'admin' then 3
        when 'member' then 2 when 'viewer' then 1 end)
        when 4 then 'owner' when 3 then 'admin' when 1 then 'viewer' else 'member'
      end,
      coalesce(min(m.created_at), users.created_at)
    from users left join organization_members m on m.user_id = users.id
    group by users.id
    on conflict (organization_id, user_id) do update
      set role = excluded.role, created_at = excluded.created_at;

    update organization_members set role = 'owner'
    where organization_id = ${sql.lit(id)} and user_id = (
      select id from users order by instance_admin desc, created_at, id limit 1
    ) and not exists (
      select 1 from organization_members where organization_id = ${sql.lit(id)} and role = 'owner'
    );

    update users set current_organization_id = ${sql.lit(id)}
    where current_organization_id is distinct from ${sql.lit(id)};
  `.execute(db);

  // The old repository-grant backfill must not recreate grants we discard.
  const backfill = await db
    .deleteFrom('repository_grant_migration')
    .where(
      'project_id',
      'in',
      db.selectFrom('projects').select('id').where('organization_id', '!=', id),
    )
    .executeTakeFirst();
  await db
    .updateTable('projects')
    .set({ organization_id: id })
    .where('organization_id', '!=', id)
    .execute();

  // Grant removal looks up outstanding credentials by organization.
  await db
    .updateTable('git_credential_issuances')
    .set({ organization_id: id })
    .where('organization_id', '!=', id)
    .execute();

  const dropped = await discardedConfiguration(db, id);
  const organizations = await db
    .deleteFrom('organizations')
    .where('id', '!=', id)
    .returning('id')
    .execute();
  await db.updateTable('organizations').set({ is_default: true }).where('id', '=', id).execute();

  if (organizations.length > 0) {
    console.warn('Single organization migration discarded configuration', {
      keptOrganizationId: id,
      droppedOrganizationIds: organizations.map((organization) => organization.id),
      discardedRows: dropped,
      discardedRepositoryGrantBackfills: Number(backfill.numDeletedRows),
    });
  }
}

async function discardedConfiguration(db: Db, id: string): Promise<Record<string, number>> {
  // Organization-owned configuration uses cascading foreign keys, including
  // tables installed by preceding migrations. Count their top-level records.
  const { rows } = await sql<{ schema: string; table: string; column: string }>`
    select distinct n.nspname as "schema", c.relname as "table", a.attname as "column"
    from pg_constraint fk
    join pg_class c on c.oid = fk.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum = fk.conkey[1]
    where fk.contype = 'f' and fk.confrelid = 'organizations'::regclass
      and fk.confdeltype = 'c' and cardinality(fk.conkey) = 1
      and fk.conrelid <> 'organization_members'::regclass
    order by "schema", "table", "column"
  `.execute(db);
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const {
      rows: [result],
    } = await sql<{ count: string }>`
      select count(*) as count from ${sql.id(row.schema, row.table)} where ${sql.id(row.column)} <> ${id}
    `.execute(db);
    if (result !== undefined && result.count !== '0') counts[row.table] = Number(result.count);
  }
  return counts;
}
