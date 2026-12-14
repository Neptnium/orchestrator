import { type Kysely, sql } from 'kysely';

/**
 * Adds optional account profile fields and queues obsolete avatar blobs for deletion.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable('users')
    .addColumn('display_name', 'varchar(64)')
    .addColumn('avatar_version', 'uuid')
    .execute();
  await sql`
    create function queue_old_user_avatar() returns trigger language plpgsql as $$
    begin
      if tg_op = 'UPDATE' then
        if old.avatar_version is not distinct from new.avatar_version then return null; end if;
      end if;
      if old.avatar_version is not null then
        insert into blob_deletions (prefix)
        values ('users/' || old.id || '/avatars/' || old.avatar_version)
        on conflict (prefix) do nothing;
      end if;
      return null;
    end;
    $$
  `.execute(db);
  await sql`
    create trigger user_avatar_cleanup after update of avatar_version or delete on users
    for each row execute function queue_old_user_avatar()
  `.execute(db);
}

/**
 * Drops profile fields and queues remaining avatars for deletion.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`update users set avatar_version = null where avatar_version is not null`.execute(db);
  await sql`drop trigger user_avatar_cleanup on users`.execute(db);
  await sql`drop function queue_old_user_avatar()`.execute(db);
  await db.schema
    .alterTable('users')
    .dropColumn('display_name')
    .dropColumn('avatar_version')
    .execute();
}
