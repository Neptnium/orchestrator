import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'kysely';
import type { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import { createDatabase } from '../db/database.js';

/*
 * The blob store of an installation with a bucket and no explicit
 * `ORCH_BLOB_STORE`. Before the selector was deduced, an unset
 * `ORCH_BLOB_STORE` meant the local store even with `ORCH_S3_BUCKET` set, so
 * an installation upgraded with an unused bucket still has its blobs on the
 * local disk. Switching it to S3 would hide them (404) and split new blobs
 * across both stores.
 *
 * The choice is a function of what the stores have persisted, checked in
 * this order: S3 object rows (`blob_objects`, written by the S3 store only)
 * mean S3 was in use; files in the local directory mean the local store was;
 * neither means a fresh installation, which uses S3. Each store keeps adding
 * to its own evidence, so the choice cannot flip while there is data to lose.
 * No marker table: the blob store is built before the server runs its
 * migrations, so a new table would not exist at the first upgraded start.
 */

/** Directory of the local store's partial writes, never a blob. */
const STAGING = '.staging';

/**
 * Start-up warning of an installation kept on the local store although a
 * bucket is set.
 */
export const KEPT_LOCAL_BLOB_STORE_WARNING =
  'ORCH_S3_BUCKET is set, but this installation keeps its blobs on the local disk ' +
  '(ORCH_BLOB_DIR) and no blob was ever written to S3: the local store stays in use. ' +
  'To move to S3, copy the blob files to the bucket (same keys, under ORCH_S3_PREFIX) first, ' +
  'then set ORCH_BLOB_STORE=s3. To keep the local store, unset ORCH_S3_BUCKET or set ' +
  'ORCH_BLOB_STORE=local. See docs/upgrade.md, "Blob store and event bus".';

/**
 * Tells whether a local store directory holds at least one blob.
 *
 * @param dir - Directory of the local store.
 * @returns True at the first regular file outside the staging directory;
 *   false for a missing or empty directory.
 */
export async function localStoreHasBlobs(dir: string): Promise<boolean> {
  let entries;
  try {
    entries = await opendir(dir);
  } catch {
    return false;
  }
  for await (const entry of entries) {
    if (entry.isFile()) return true;
    if (entry.isDirectory() && entry.name !== STAGING) {
      if (await localStoreHasBlobs(join(dir, entry.name))) return true;
    }
  }
  return false;
}

/**
 * Chooses the store of an installation whose bucket was not selected
 * explicitly (see the module comment).
 *
 * @param config - Validated configuration, with a bucket.
 * @param logger - Logger of the store's pool errors.
 * @returns `s3` when S3 already holds objects or nothing holds blobs,
 *   `local` when only the local directory does.
 * @throws Error when the database cannot be reached.
 */
export async function chooseDeducedBlobStore(
  config: AppConfig,
  logger: JsonLogger,
): Promise<'local' | 's3'> {
  const db = createDatabase(config.databaseUrl, 1, logger);
  try {
    // The server migrates after it builds the store: on a new database the
    // table does not exist yet.
    const { rows } = await sql<{ present: boolean }>`
      select to_regclass('blob_objects') is not null as present
    `.execute(db);
    if (rows[0]?.present === true) {
      const used = await db.selectFrom('blob_objects').select('key').limit(1).executeTakeFirst();
      if (used !== undefined) return 's3';
    }
  } finally {
    await db.destroy();
  }
  return (await localStoreHasBlobs(config.blob.dir)) ? 'local' : 's3';
}
