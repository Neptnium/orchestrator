import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type RawBuilder, sql } from 'kysely';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';

/**
 * How long the intent of a write in progress stays out of every server's
 * sweep. Renewed a few times per lease while the write runs.
 */
const STAGING_LEASE_SECONDS = 600;

/**
 * Deletes Postgres-backed blob cleanup intents and retries failures.
 *
 * @remarks
 * The intent of a write in progress (`stage`, `stagePrefix`) is due only
 * after a lease that its server renews while writing and gives up when the
 * write ends: another server's sweep never deletes a prefix still being
 * written, and an intent left by a server that stopped is swept once its
 * lease runs out.
 */
@Injectable()
export class BlobCleanupService {
  private readonly logger: JsonLogger;
  // The blob operation can outlast a lost database connection. The owning
  // process skips its in-flight writes even if Postgres releases their locks.
  private readonly writing = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private sweep: Promise<void> | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('blob-cleanup');
  }

  /**
   * Reserves a fresh prefix before an ingest can write files there.
   * @param sessionId - Session that owns the files.
   * @param write - Ingest, which cancels the intent in its own transaction before writing.
   * @returns The ingest result.
   */
  async stage<T>(sessionId: string, write: (prefix: string) => Promise<T>): Promise<T> {
    const prefix = `sessions/${sessionId}/events/${randomUUID()}`;
    return this.stagePrefix(prefix, write);
  }

  /**
   * Reserves an unused blob prefix with a deletion intent before writing.
   * @param prefix - Fresh server-assigned key or prefix.
   * @param write - Writer, which cancels the intent in the committing transaction.
   * @returns The write result.
   */
  async stagePrefix<T>(prefix: string, write: (prefix: string) => Promise<T>): Promise<T> {
    this.writing.add(prefix);
    let renewal: NodeJS.Timeout | null = null;
    try {
      await this.db
        .insertInto('blob_deletions')
        .values({ prefix, retry_at: leaseEnd() })
        .onConflict((conflict) => conflict.column('prefix').doUpdateSet({ retry_at: leaseEnd() }))
        .execute();
      renewal = setInterval(
        () => {
          void this.setRetry(prefix, leaseEnd());
        },
        (STAGING_LEASE_SECONDS * 1000) / 4,
      );
      renewal.unref();
      return await write(prefix);
    } finally {
      if (renewal !== null) clearInterval(renewal);
      this.writing.delete(prefix);
      // Still there when the write failed: any server may sweep it now.
      await this.setRetry(prefix, sql<Date>`now()`);
    }
  }

  /**
   * Moves the time an intent becomes due, if it still exists.
   *
   * @param prefix - The intent's prefix.
   * @param retryAt - The new time.
   */
  private async setRetry(prefix: string, retryAt: RawBuilder<Date>): Promise<void> {
    try {
      await this.db
        .updateTable('blob_deletions')
        .set({ retry_at: retryAt })
        .where('prefix', '=', prefix)
        .execute();
    } catch (error) {
      this.logger.warn('could not move a blob cleanup intent', { prefix, error: String(error) });
    }
  }

  /**
   * Registers a deletion. When using a transaction, it is visible only after commit.
   * @param db - Connection or transaction.
   * @param prefix - Blob prefix to remove.
   */
  async enqueue(db: DbOrTx, prefix: string): Promise<void> {
    await db
      .insertInto('blob_deletions')
      .values({ prefix })
      .onConflict((conflict) => conflict.column('prefix').doNothing())
      .execute();
  }

  /**
   * Cancels cleanup in the same transaction that will publish the blobs. Rollback restores it.
   * @param tx - Ingest transaction.
   * @param prefix - Reserved prefix.
   * @throws Error if another worker already processed the intent.
   */
  async keepOnCommit(tx: Tx, prefix: string): Promise<void> {
    await tx
      .deleteFrom('blob_deletions')
      .where('prefix', '=', prefix)
      .returning('prefix')
      .executeTakeFirstOrThrow();
  }

  /** Starts polling due rows, including intents left by an earlier server process. */
  start(): void {
    this.timer = setInterval(() => {
      this.sweep ??= this.drain()
        .catch((error: unknown) => {
          this.logger.warn('could not poll blob deletions', { error: String(error) });
        })
        .finally(() => {
          this.sweep = null;
        });
    }, 500);
  }

  /** Stops polling and waits for the current deletion to settle. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.sweep;
  }

  private async drain(): Promise<void> {
    while (this.timer !== null) {
      const processed = await this.db.transaction().execute(async (tx) => {
        const claim = await sql<{ locked: boolean }>`select pg_try_advisory_xact_lock(
          hashtext('orch.blob_cleanup')) as locked`.execute(tx);
        if (!claim.rows[0]?.locked) return false;
        let due = tx
          .selectFrom('blob_deletions')
          .select('prefix')
          .where('retry_at', '<=', sql<Date>`now()`);
        if (this.writing.size > 0) due = due.where('prefix', 'not in', [...this.writing]);
        const row = await due
          .orderBy('retry_at')
          .limit(1)
          .forUpdate()
          .skipLocked()
          .executeTakeFirst();
        if (row === undefined || this.writing.has(row.prefix)) return false;
        try {
          await this.blobs.deletePrefix(row.prefix);
        } catch (error) {
          this.logger.warn('blob deletion failed; will retry', {
            prefix: row.prefix,
            error: String(error),
          });
          await tx
            .updateTable('blob_deletions')
            .set({ retry_at: sql<Date>`now() + interval '2 seconds'` })
            .where('prefix', '=', row.prefix)
            .execute();
          return true;
        }
        await tx.deleteFrom('blob_deletions').where('prefix', '=', row.prefix).execute();
        return true;
      });
      if (!processed) return;
    }
  }
}

/**
 * The end of a staging lease from now.
 *
 * @returns The SQL time.
 */
function leaseEnd(): RawBuilder<Date> {
  return sql<Date>`now() + make_interval(secs => ${STAGING_LEASE_SECONDS})`;
}
