import type { AppConfig } from '../config/config.js';
import type { Db } from '../db/database.js';
import type { BlobStore } from './blob-store.js';
import { LocalDiskBlobStore } from './local-disk-blob-store.js';
import { S3BlobStore } from './s3-blob-store.js';

/**
 * Builds the blob store selected by `ORCH_BLOB_STORE`.
 *
 * @remarks
 * The S3 store checks its bucket before it is returned, so a server never
 * starts with a bucket it cannot reach (an async provider factory: Nest
 * waits for it).
 *
 * @param config - Validated configuration.
 * @param db - Database, for the S3 store's usage rows.
 * @returns The store.
 * @throws Error when the S3 bucket cannot be reached at start.
 */
export async function createBlobStore(config: AppConfig, db: Db): Promise<BlobStore> {
  if (config.blob.s3 === null) return new LocalDiskBlobStore(config.blob.dir, config.blob);
  const store = new S3BlobStore(config.blob.s3, db, config.blob);
  await store.start();
  return store;
}
