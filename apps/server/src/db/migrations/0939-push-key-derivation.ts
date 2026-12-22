import { sql } from 'kysely';
import type { Db } from '../database.js';

/**
 * Records which key sealed the stored VAPID private key.
 *
 * Web Push used to seal it with its own variable, `ORCH_PUSH_ENCRYPTION_KEY`;
 * it now uses a key derived from `ORCH_ENVIRONMENT_KEY`. A row stored before
 * this migration is `push_encryption_key`. The reseal itself needs the keys,
 * which only the server process has, so it runs at start-up
 * (`PushService.start`): it reseals the row with the derived key while the
 * old variable is still set, or replaces the VAPID pair when it is not.
 * Knowing the sealing key lets the server tell that upgrade apart from a
 * wrong `ORCH_ENVIRONMENT_KEY`, where the row is kept untouched.
 * @param db - Database in the migration transaction.
 */
export async function up(db: Db): Promise<void> {
  await sql`
    alter table push_vapid_keys
      add column sealed_with text not null default 'push_encryption_key'
        check (sealed_with in ('push_encryption_key', 'environment_key'))
  `.execute(db);
}

/**
 * Drops the marker. A row sealed with the derived key stays unreadable for a
 * server that only has `ORCH_PUSH_ENCRYPTION_KEY`.
 * @param db - Database to migrate.
 */
export async function down(db: Db): Promise<void> {
  await sql`alter table push_vapid_keys drop column sealed_with`.execute(db);
}
