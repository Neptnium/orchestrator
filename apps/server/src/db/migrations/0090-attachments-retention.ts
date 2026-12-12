import { type Kysely, sql } from 'kysely';

/**
 * Tracks the life of each attachment (SEC-08): a row is `pending` from before
 * its bytes are written until they are, and deleting a row, by the retention
 * sweep or by the owner's cascade, queues its blob for deletion in the same
 * transaction. Existing rows are ready and count as uploaded now.
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table attachments
      add column state text not null default 'ready' check (state in ('pending', 'ready')),
      add column created_at timestamptz not null default now();
    alter table attachments alter column state drop default;
    create index attachments_owner on attachments (owner_id);
    create index attachments_created on attachments (created_at);
    create function attachments_queue_blob_deletion() returns trigger
      language plpgsql as $$
      begin
        insert into blob_deletions (prefix)
          values ('attachments/' || old.owner_id::text || '/' || old.id::text)
          on conflict (prefix) do nothing;
        return null;
      end
      $$;
    create trigger attachments_blob_deletion after delete on attachments
      for each row execute function attachments_queue_blob_deletion();
  `.execute(db);
}

/**
 * Removes the attachment life cycle columns and the blob deletion trigger.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger attachments_blob_deletion on attachments;
    drop function attachments_queue_blob_deletion();
    drop index attachments_created;
    drop index attachments_owner;
    alter table attachments drop column created_at, drop column state;
  `.execute(db);
}
