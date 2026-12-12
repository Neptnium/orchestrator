import { type Kysely, sql } from 'kysely';

/**
 * Creates the latest usage reports and seeds them from existing session history.
 * @param db - Migration connection.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table usage_reports (
      user_id uuid not null references users (id) on delete cascade,
      driver text not null,
      account_label text collate "C",
      plan_label text,
      meters jsonb not null,
      session_id uuid not null,
      reported_at timestamptz not null,
      seq integer not null,
      unique nulls not distinct (user_id, driver, account_label)
    );

    insert into usage_reports
      (user_id, driver, account_label, plan_label, meters, session_id, reported_at, seq)
    select distinct on (s.owner_id, s.driver, e.payload->>'accountLabel' collate "C")
      s.owner_id, s.driver, e.payload->>'accountLabel', e.payload->>'planLabel',
      e.payload->'meters', e.session_id, e.created_at, e.seq
    from session_events e
    join sessions s on s.id = e.session_id
    where e.type = 'usage.updated' and e.payload->>'driver' = s.driver
    order by s.owner_id, s.driver, e.payload->>'accountLabel' collate "C",
      e.created_at desc, e.seq desc, e.session_id desc;
  `.execute(db);
}

/**
 * Drops the usage projection.
 * @param db - Migration connection.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('usage_reports').execute();
}
