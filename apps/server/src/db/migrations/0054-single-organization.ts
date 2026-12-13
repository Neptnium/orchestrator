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
  const scopedProviders = await db
    .selectFrom('saml_providers')
    .select('id')
    .where('organization_id', '=', id)
    .where((eb) => eb.exists(eb.selectFrom('organizations').select('id').where('id', '!=', id)))
    .orderBy('id')
    .execute();
  const addedMembers =
    scopedProviders.length === 0
      ? undefined
      : await db
          .selectFrom('users')
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('organization_members')
                  .select('user_id')
                  .where('organization_id', '=', id)
                  .whereRef('user_id', '=', 'users.id'),
              ),
            ),
          )
          .executeTakeFirstOrThrow();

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
  const removedSecretReferences = await clearMovedSecretReferences(db, id);
  await moveProjectData(db, id);
  await mergeBudgetUsage(db, id);

  // Grant removal looks up outstanding credentials by organization.
  await db
    .updateTable('git_credential_issuances')
    .set({ organization_id: id })
    .where(
      'organization_id',
      'in',
      db.selectFrom('organizations').select('id').where('id', '!=', id),
    )
    .execute();

  const dropped = await discardedConfiguration(db, id);
  const clearedDeletion = await db
    .updateTable('organizations')
    .set({ delete_at: null })
    .where('id', '=', id)
    .where('delete_at', 'is not', null)
    .returning('id')
    .executeTakeFirst();
  const organizations = await db
    .deleteFrom('organizations')
    .where('id', '!=', id)
    .returning(['id', 'delete_at'])
    .execute();
  await db.updateTable('organizations').set({ is_default: true }).where('id', '=', id).execute();

  if (addedMembers !== undefined) {
    console.warn('Single organization migration expands scoped SAML sign-in access', {
      organizationId: id,
      providerIds: scopedProviders.map((provider) => provider.id),
      addedMemberCount: Number(addedMembers.count),
    });
  }
  if (organizations.length > 0 || clearedDeletion !== undefined) {
    console.warn('Single organization migration discarded configuration', {
      keptOrganizationId: id,
      droppedOrganizationIds: organizations.map((organization) => organization.id),
      discardedRows: dropped,
      discardedRepositoryGrantBackfills: Number(backfill.numDeletedRows),
      removedSecretReferences,
      clearedDeletionDeadline: clearedDeletion !== undefined,
      discardedErasureDeadlines: organizations.flatMap(({ id: organizationId, delete_at }) =>
        delete_at === null ? [] : [{ organizationId, deadline: delete_at.toISOString() }],
      ),
    });
  }
}

async function clearMovedSecretReferences(db: Db, id: string) {
  // External lookups are namespaced by organization. An unset project entry
  // also masks shared variables after the project changes organizations.
  const { rows } = await sql<{ projectId: string; name: string }>`
    with cleared as (
      update project_environment e set reference = null
      from projects p where p.id = e.project_id and p.organization_id <> ${id}
        and e.reference is not null
      returning e.project_id, e.name
    ), masked as (
      insert into project_environment (project_id, name, value_length)
      select p.id, s.name, 0
      from projects p join organization_secrets s on s.organization_id = p.organization_id
      where p.organization_id <> ${id}
      on conflict (project_id, name) do nothing
      returning project_id, name
    )
    select project_id as "projectId", name from cleared
    union all select project_id, name from masked
    order by "projectId", name
  `.execute(db);
  return rows;
}

async function moveProjectData(db: Db, id: string): Promise<void> {
  const organizationId = sql`${sql.lit(id)}::uuid`;
  const discardedOrganizations = sql`select id from organizations where id <> ${organizationId}`;
  await sql`
    -- Check the project-membership composite foreign key after both rows move.
    with moved as (
      update projects set organization_id = ${organizationId}
      where organization_id <> ${organizationId} returning id
    )
    update project_members m set organization_id = ${organizationId}
    from moved where m.project_id = moved.id;

    insert into project_members (project_id, organization_id, user_id, added_by)
    select id, organization_id, owner_id, null from projects
    on conflict do nothing;

    update sandboxes set organization_id = ${organizationId}
    where organization_id <> ${organizationId};
    update budget_limits set organization_id = ${organizationId}
    where organization_id <> ${organizationId} and scope = 'project';
    update usage_reports set organization_id = ${organizationId}
    where organization_id in (${discardedOrganizations});
    update usage_model_requests set organization_id = ${organizationId}
    where organization_id in (${discardedOrganizations});

    with moved as (
      delete from attachment_organization_usage where organization_id <> ${organizationId}
      returning attachment_id, last_used_at
    )
    insert into attachment_organization_usage (attachment_id, organization_id, last_used_at)
    select attachment_id, ${organizationId}, max(last_used_at) from moved group by attachment_id
    on conflict (attachment_id, organization_id) do update set
      last_used_at = greatest(attachment_organization_usage.last_used_at, excluded.last_used_at);
  `.execute(db);
}

async function mergeBudgetUsage(db: Db, id: string): Promise<void> {
  const organizationId = sql`${sql.lit(id)}::uuid`;
  const discardedOrganizations = sql`select id from organizations where id <> ${organizationId}`;
  // Leave personal usage and previously erased organizations out of the merge.
  await sql`
    with moved as (
      delete from budget_usage_daily where organization_id in (${discardedOrganizations})
      returning day, project_id, user_id, input_tokens, output_tokens, turns, requests
    )
    insert into budget_usage_daily
    select day, ${organizationId}, project_id, user_id,
      sum(input_tokens), sum(output_tokens), sum(turns), sum(requests)
    from moved group by day, project_id, user_id
    on conflict (organization_id, day, project_id, user_id) do update set
      input_tokens = budget_usage_daily.input_tokens + excluded.input_tokens,
      output_tokens = budget_usage_daily.output_tokens + excluded.output_tokens,
      turns = budget_usage_daily.turns + excluded.turns,
      requests = budget_usage_daily.requests + excluded.requests;

    with moved as (
      delete from budget_usage_rollups where organization_id in (${discardedOrganizations})
      returning period, start_date, scope,
        case when scope = 'organization' then ${organizationId} else scope_id end as scope_id,
        input_tokens, output_tokens, turns, requests
    )
    insert into budget_usage_rollups
    select period, start_date, ${organizationId}, scope, scope_id,
      sum(input_tokens), sum(output_tokens), sum(turns), sum(requests)
    from moved group by period, start_date, scope, scope_id
    on conflict (organization_id, period, start_date, scope, scope_id) do update set
      input_tokens = budget_usage_rollups.input_tokens + excluded.input_tokens,
      output_tokens = budget_usage_rollups.output_tokens + excluded.output_tokens,
      turns = budget_usage_rollups.turns + excluded.turns,
      requests = budget_usage_rollups.requests + excluded.requests;

    with moved as (
      delete from budget_usage_pending where organization_id in (${discardedOrganizations}) returning month
    )
    insert into budget_usage_pending (month, organization_id)
    select distinct month, ${organizationId} from moved
    on conflict do nothing;
  `.execute(db);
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
