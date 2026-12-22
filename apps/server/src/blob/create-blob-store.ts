import type { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import { readBlobQuotas } from '../data-lifecycle/installation-data.js';
import { createDatabase } from '../db/database.js';
import { chooseDeducedBlobStore, KEPT_LOCAL_BLOB_STORE_WARNING } from './blob-store-choice.js';
import type { BlobStore } from './blob-store.js';
import { LocalDiskBlobStore } from './local-disk-blob-store.js';
import { S3BlobStore } from './s3-blob-store.js';

/**
 * Connections of the S3 store's own pool, for its usage rows: a few short
 * transactions at a time.
 */
export const S3_USAGE_CONNECTIONS = 4;

/** Connections of the local store's pool, which only reads its limits. */
const LOCAL_LIMIT_CONNECTIONS = 1;

/**
 * Builds the blob store: S3 when `ORCH_S3_BUCKET` is set (or the deprecated
 * `ORCH_BLOB_STORE` says so), the local disk otherwise. Logs the warning of a
 * contradicting `ORCH_BLOB_STORE`. Without an explicit `ORCH_BLOB_STORE`, an
 * installation that already holds local blobs and never wrote to S3 stays on
 * the local store, with a warning (`chooseDeducedBlobStore`).
 *
 * @remarks
 * The S3 store checks its bucket before it is returned, so a server never
 * starts with a bucket it cannot reach (an async provider factory: Nest
 * waits for it). It gets a pool of its own for its usage rows: the ingest
 * writes blobs while holding a connection of the server's pool, so taking a
 * second one from that pool could wait for ever once all are held. The
 * session and store limits are read from the installation settings at each
 * write (Data › Storage limits): the S3 store reads them with its usage rows,
 * the local store from a pool of one connection of its own, for the same
 * reason.
 *
 * @param config - Validated configuration.
 * @param logger - Logger for the errors of the store's idle connections.
 * @returns The store.
 * @throws Error when the S3 bucket cannot be reached at start.
 */
export async function createBlobStore(config: AppConfig, logger: JsonLogger): Promise<BlobStore> {
  if (config.selectorWarnings.blobStore !== null) logger.warn(config.selectorWarnings.blobStore);
  if (
    config.blob.s3 !== null &&
    !config.blob.storeExplicit &&
    (await chooseDeducedBlobStore(config, logger)) === 'local'
  ) {
    logger.warn(KEPT_LOCAL_BLOB_STORE_WARNING);
    return localBlobStore(config, logger);
  }
  if (config.blob.s3 === null) return localBlobStore(config, logger);
  const db = createDatabase(config.databaseUrl, S3_USAGE_CONNECTIONS, logger);
  const store = new S3BlobStore(config.blob.s3, db, config.blob, true, (tx) =>
    readBlobQuotas(tx, config),
  );
  try {
    await store.start();
  } catch (error) {
    await db.destroy();
    throw error;
  }
  return store;
}

function localBlobStore(config: AppConfig, logger: JsonLogger): LocalDiskBlobStore {
  const db = createDatabase(config.databaseUrl, LOCAL_LIMIT_CONNECTIONS, logger);
  return new LocalDiskBlobStore(config.blob.dir, config.blob, {
    quotas: () => readBlobQuotas(db, config),
    onDestroy: () => db.destroy(),
  });
}
