import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Persists lifecycle policies, deletion deadlines, attachment references and export jobs.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    alter table users add column delete_at timestamptz;
    alter table organizations
      add column delete_at timestamptz,
      add column retention jsonb;
    create index lifecycle_users_due on users (delete_at) where delete_at is not null;
    create index lifecycle_organizations_due on organizations (delete_at) where delete_at is not null;

    alter table attachments add column blob_owner_id uuid;
    update attachments set blob_owner_id = owner_id;
    alter table attachments alter column blob_owner_id set not null;
    alter table attachments drop constraint attachments_owner_id_fkey;
    alter table attachments alter column owner_id drop not null;
    alter table attachments add foreign key (owner_id) references users on delete set null;

    create or replace function attachments_queue_blob_deletion() returns trigger
      language plpgsql as $$
      begin
        insert into blob_deletions (prefix)
          values ('attachments/' || old.blob_owner_id::text || '/' || old.id::text)
          on conflict (prefix) do nothing;
        return null;
      end
      $$;
    create function lifecycle_attachment_blob_owner() returns trigger language plpgsql as $$
      begin
        new.blob_owner_id := new.owner_id;
        return new;
      end
      $$;
    create trigger lifecycle_attachment_blob_owner before insert on attachments
      for each row execute function lifecycle_attachment_blob_owner();

    create table session_attachments (
      session_id uuid not null references sessions on delete cascade,
      attachment_id uuid not null references attachments on delete restrict,
      primary key (session_id, attachment_id)
    );
    create function lifecycle_delete_unshared_attachments() returns trigger language plpgsql as $$
      begin
        delete from attachments a where a.owner_id = old.id and not exists (
          select 1 from session_attachments ref where ref.attachment_id = a.id
        );
        return old;
      end
      $$;
    create trigger lifecycle_delete_unshared_attachments before delete on users
      for each row execute function lifecycle_delete_unshared_attachments();
    create index lifecycle_attachment_references on session_attachments (attachment_id);
    create table attachment_organization_usage (
      attachment_id uuid not null references attachments on delete cascade,
      organization_id uuid not null references organizations on delete cascade,
      last_used_at timestamptz not null default now(),
      primary key (attachment_id, organization_id)
    );
    create index lifecycle_org_attachments on attachment_organization_usage (organization_id, last_used_at);

    insert into session_attachments (session_id, attachment_id)
      select refs.session_id, attachments.id
      from (
        select session_id, command -> 'attachments' as refs from runner_commands
          where kind = 'session.prompt'
        union all
        select session_id, payload -> 'attachments' from session_events
          where type in ('user.message', 'prompt.queued')
      ) refs
      cross join lateral jsonb_array_elements(case jsonb_typeof(refs.refs)
        when 'array' then refs.refs else '[]'::jsonb end) ref
      join attachments on attachments.id::text = ref ->> 'id'
      on conflict do nothing;
    update attachments set referenced_at = coalesce(referenced_at, now())
      where id in (select attachment_id from session_attachments);
    insert into attachment_organization_usage (attachment_id, organization_id, last_used_at)
      select distinct refs.attachment_id, projects.organization_id, attachments.referenced_at
      from session_attachments refs join sessions on sessions.id = refs.session_id
      join projects on projects.id = sessions.project_id
      join attachments on attachments.id = refs.attachment_id;

    create function lifecycle_track_attachments() returns trigger language plpgsql as $$
      begin
        if new.kind = 'session.prompt' and jsonb_typeof(new.command -> 'attachments') = 'array' then
          insert into session_attachments (session_id, attachment_id)
            select new.session_id, (ref ->> 'id')::uuid
            from jsonb_array_elements(new.command -> 'attachments') ref on conflict do nothing;
          insert into attachment_organization_usage (attachment_id, organization_id)
            select distinct (ref ->> 'id')::uuid, projects.organization_id
            from jsonb_array_elements(new.command -> 'attachments') ref
            join sessions on sessions.id = new.session_id
            join projects on projects.id = sessions.project_id
            on conflict (attachment_id, organization_id) do update set last_used_at = now();
        end if;
        return null;
      end
      $$;
    create trigger lifecycle_track_attachments after insert on runner_commands
      for each row execute function lifecycle_track_attachments();

    alter table usage_reports add column organization_id uuid;
    alter table usage_model_requests add column organization_id uuid;
    update usage_reports as usage set organization_id = projects.organization_id
      from sessions join projects on projects.id = sessions.project_id where sessions.id = usage.session_id;
    update usage_model_requests as usage set organization_id = projects.organization_id
      from sessions join projects on projects.id = sessions.project_id where sessions.id = usage.session_id;
    create function lifecycle_usage_organization() returns trigger language plpgsql as $$
      begin
        select p.organization_id into new.organization_id
        from sessions s left join projects p on p.id = s.project_id
        where s.id = new.session_id for key share of s;
        -- A vendor response can arrive after erasure canceled the session.
        -- Do not recreate organization usage as an unscoped personal record.
        if tg_table_name = 'usage_model_requests' and not found then return null; end if;
        return new;
      end
      $$;
    create trigger lifecycle_usage_reports_scope before insert or update of session_id on usage_reports
      for each row execute function lifecycle_usage_organization();
    create trigger lifecycle_model_usage_scope before insert on usage_model_requests
      for each row execute function lifecycle_usage_organization();
    create index lifecycle_usage_reports on usage_reports (organization_id, reported_at);
    create index lifecycle_model_usage on usage_model_requests (organization_id, started_at);

    create table data_exports (
      id uuid primary key,
      user_id uuid not null references users on delete cascade,
      organization_id uuid references organizations on delete cascade,
      status text not null default 'pending'
        check (status in ('pending', 'ready', 'downloaded', 'expired', 'failed')),
      created_at timestamptz not null default now(),
      expires_at timestamptz,
      download_nonce uuid,
      downloaded_at timestamptz,
      bytes bigint
    );
    create index lifecycle_export_user on data_exports (user_id, created_at desc);
    create index lifecycle_export_org on data_exports (organization_id);
    create table data_export_chunks (
      export_id uuid not null references data_exports on delete cascade,
      seq integer not null,
      bytes bytea not null,
      primary key (export_id, seq)
    );
    alter table git_credential_issuances add column deletion_requested_at timestamptz;
    create index lifecycle_credential_issuances on git_credential_issuances (deletion_requested_at)
      where deletion_requested_at is not null;

    create table lifecycle_audit_retention (
      organization_id uuid primary key,
      days integer
    );
    create table lifecycle_erased_accounts (
      id_digest bytea primary key
    );
    create table lifecycle_resource_deletions (
      kind text not null check (kind in ('sandbox', 'agent_home')),
      id uuid not null,
      retry_at timestamptz not null default now(),
      primary key (kind, id)
    );

    create function lifecycle_queue_session_blobs() returns trigger language plpgsql as $$
      begin
        insert into blob_deletions (prefix) values ('sessions/' || old.id)
          on conflict (prefix) do update set retry_at = now();
        return null;
      end
      $$;
    create trigger lifecycle_queue_session_blobs after delete on sessions
      for each row execute function lifecycle_queue_session_blobs();

    create or replace function audit_events_append_only() returns trigger language plpgsql as $$
      begin
        if tg_op = 'DELETE' and current_setting('orch.audit_prune', true) = 'on' then
          return old;
        end if;
        if tg_op = 'UPDATE' and current_setting('orch.audit_anonymize', true) = 'on'
          and new.actor_kind = 'anonymous' and new.actor_user_id is null
          and new.actor_sandbox_id is null and new.actor_session_id is null and new.actor_label is null
          and new.target_id is null and new.ip is null and new.user_agent is null
          and new.dedupe_key is null and new.metadata = '{}'::jsonb
          and (new.id, new.occurred_at, new.action, new.target_kind, new.outcome)
            is not distinct from (old.id, old.occurred_at, old.action, old.target_kind, old.outcome)
          and new.organization_id is not distinct from old.organization_id then
          return new;
        end if;
        raise exception 'audit_events is append-only (%)', tg_op using errcode = 'insufficient_privilege';
      end
      $$;

    create function lifecycle_audit_identity() returns trigger language plpgsql as $$
      begin
        -- Wait for any in-flight erasure, then check explicit tombstones.
        -- Older audit records can legitimately name IDs that were never erased.
        if new.organization_id is not null then
          perform id from organizations where id = new.organization_id for key share;
        end if;
        if new.actor_user_id is not null then
          perform id from users where id = new.actor_user_id for key share;
        end if;
        if new.action <> 'data.deletion.complete' and (
          (new.organization_id is not null and exists (
            select 1 from lifecycle_audit_retention where organization_id = new.organization_id
          )) or exists (
            select 1 from lifecycle_erased_accounts
            where id_digest = sha256(convert_to(new.actor_user_id::text, 'UTF8'))
              or (new.target_kind = 'user' and id_digest = sha256(convert_to(new.target_id, 'UTF8')))
          )
        ) then
          new.actor_kind := 'anonymous';
          new.actor_user_id := null;
          new.actor_sandbox_id := null;
          new.actor_session_id := null;
          new.actor_label := null;
          new.target_id := null;
          new.ip := null;
          new.user_agent := null;
          new.dedupe_key := null;
          new.metadata := '{}'::jsonb;
        end if;
        return new;
      end
      $$;
    create trigger lifecycle_audit_identity before insert on audit_events
      for each row execute function lifecycle_audit_identity();
  `.execute(db);
}

/**
 * Restores the previous schema after lifecycle cleanup has settled.
 *
 * @remarks
 * Erased content and anonymized audit fields cannot be restored by a schema rollback.
 * Shared attachments without an account and outstanding external cleanup need the
 * lifecycle schema until their references and resources are removed.
 *
 * @param db - Database in the migration transaction.
 * @throws Error if reverting would strand files or provider resources.
 */
export async function down(db: Db): Promise<void> {
  await sql`
    do $$
    begin
      if exists (select 1 from attachments where owner_id is null)
        or exists (select 1 from lifecycle_resource_deletions) then
        raise exception 'Retention rollback requires shared files and external cleanup to settle';
      end if;
    end
    $$;

    drop trigger lifecycle_audit_identity on audit_events;
    drop function lifecycle_audit_identity();
    create or replace function audit_events_append_only() returns trigger
      language plpgsql as $$
      begin
        if tg_op = 'DELETE' and current_setting('orch.audit_prune', true) = 'on' then
          return old;
        end if;
        raise exception 'audit_events is append-only (%)', tg_op
          using errcode = 'insufficient_privilege';
      end
      $$;
    drop table lifecycle_erased_accounts, lifecycle_audit_retention;

    drop trigger lifecycle_queue_session_blobs on sessions;
    drop function lifecycle_queue_session_blobs();
    drop table lifecycle_resource_deletions, data_export_chunks, data_exports;
    alter table git_credential_issuances drop column deletion_requested_at;

    drop trigger lifecycle_usage_reports_scope on usage_reports;
    drop trigger lifecycle_model_usage_scope on usage_model_requests;
    drop function lifecycle_usage_organization();
    alter table usage_reports drop column organization_id;
    alter table usage_model_requests drop column organization_id;

    drop trigger lifecycle_track_attachments on runner_commands;
    drop function lifecycle_track_attachments();
    drop trigger lifecycle_delete_unshared_attachments on users;
    drop function lifecycle_delete_unshared_attachments();
    drop table attachment_organization_usage, session_attachments;
    drop trigger lifecycle_attachment_blob_owner on attachments;
    drop function lifecycle_attachment_blob_owner();
    create or replace function attachments_queue_blob_deletion() returns trigger
      language plpgsql as $$
      begin
        insert into blob_deletions (prefix)
          values ('attachments/' || old.owner_id::text || '/' || old.id::text)
          on conflict (prefix) do nothing;
        return null;
      end
      $$;
    alter table attachments
      drop constraint attachments_owner_id_fkey,
      alter column owner_id set not null,
      add foreign key (owner_id) references users on delete cascade,
      drop column blob_owner_id;

    alter table organizations drop column retention, drop column delete_at;
    alter table users drop column delete_at;
  `.execute(db);
}
