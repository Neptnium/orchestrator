import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';

/** Deletes Postgres-backed blob cleanup intents and retries failures. */
@Injectable()
export class BlobCleanupService {
  private readonly logger: JsonLogger;
  // The local filesystem operation can outlast a lost database connection.
  // The owning process skips its in-flight writes even if Postgres releases their locks.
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
    try {
      await this.enqueue(this.db, prefix);
      return await write(prefix);
    } finally {
      this.writing.delete(prefix);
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
