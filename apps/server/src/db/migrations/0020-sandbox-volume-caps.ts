import { type Kysely, sql } from 'kysely';

/**
 * SEC-09: bounds what one sandbox could make the server keep, and repairs
 * what it may already have planted.
 *
 * - A usage reading stamped in the future would never be replaced by an
 *   honest one, so it is deleted (the next reading recreates the row); a
 *   `last_activity_at` in the future becomes now. Uses the default allowed
 *   skew of `ORCH_RUNNER_CLOCK_SKEW_SECONDS` (5 minutes). The events stay as
 *   stored: `session_events` is append-only.
 * - One unread `needs_input` notification per session: the oldest is kept
 *   unread, the others are marked read. An unread alert stands for the
 *   requests made since the one that raised it, so the oldest covers them all.
 *   It records that request's seq (`request_seq`), read from the log once
 *   here, so resolutions need not read the history.
 * - Notification receipts get the session they are about and are deleted
 *   with it. Permission receipts name their session in their key; others take
 *   it from their notification while it is shown, and stay without one
 *   otherwise. Permission receipts of a deleted session are deleted.
 *   `ci_failed` receipts stay without a session: pull request sync dedupes
 *   them by repository, pull request and head across sessions.
 *
 * @param db - Database to migrate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    delete from usage_reports where reported_at > now() + interval '5 minutes'
  `.execute(db);
  await sql`
    update sessions set last_activity_at = now()
    where last_activity_at > now() + interval '5 minutes'
  `.execute(db);
  await sql`
    update notifications set read_at = clock_timestamp()
    where type = 'needs_input' and read_at is null and session_id is not null
      and id not in (
        select distinct on (session_id) id from notifications
        where type = 'needs_input' and read_at is null and session_id is not null
        order by session_id, position
      )
  `.execute(db);
  await sql`alter table notifications add column request_seq integer`.execute(db);
  await sql`
    update notifications alert set request_seq = (
      select min(event.seq) from session_events event
      where event.session_id = alert.session_id and event.type = 'permission.requested'
        and event.payload->>'turnId' = alert.dedupe_key::jsonb ->> 1
        and event.payload->>'requestId' = alert.dedupe_key::jsonb ->> 2
    )
    where alert.type = 'needs_input' and alert.read_at is null and alert.session_id is not null
  `.execute(db);
  await sql`
    alter table notification_receipts
      add column session_id uuid references sessions (id) on delete cascade
  `.execute(db);
  await sql`
    create index notification_receipts_session_idx on notification_receipts (session_id)
  `.execute(db);
  // Permission keys are JSON.stringify([sessionId, turnId, requestId]).
  await sql`
    update notification_receipts receipt set session_id = session.id
    from sessions session
    where receipt.type = 'needs_input' and receipt.dedupe_key like '["%'
      and session.id::text = substring(receipt.dedupe_key from 3 for 36)
  `.execute(db);
  await sql`
    update notification_receipts receipt set session_id = notification.session_id
    from notifications notification
    where receipt.session_id is null and notification.session_id is not null
      and receipt.type <> 'ci_failed'
      and notification.user_id = receipt.user_id and notification.type = receipt.type
      and notification.dedupe_key = receipt.dedupe_key
  `.execute(db);
  await sql`
    delete from notification_receipts where type = 'needs_input' and session_id is null
  `.execute(db);
}

/**
 * Removes the receipts' session column and the alerts' request seq. The
 * repaired rows are not restored.
 * @param db - Database to migrate back.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table notification_receipts drop column session_id`.execute(db);
  await sql`alter table notifications drop column request_seq`.execute(db);
}
