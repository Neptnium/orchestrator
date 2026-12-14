import { PRODUCT_VERSION } from '@app/protocol';
import {
  CompiledQuery,
  Kysely,
  type LogConfig,
  PostgresDialect,
  sql,
  type Transaction,
} from 'kysely';
import { DEFAULT_MIGRATION_TABLE, Migrator } from 'kysely/migration';
import pg from 'pg';
import { migrationProvider } from './migration-provider.js';
import type { Database } from './schema.js';

/** Injection token of the shared Kysely instance. */
export const DATABASE = Symbol('DATABASE');

/** The Kysely instance type used across the server. */
export type Db = Kysely<Database>;

/** A Kysely transaction on the server database. */
export type Tx = Transaction<Database>;

/** A connection or a transaction: functions that write take either. */
export type DbOrTx = Db | Tx;

/** Connection counts of a database handle's pool, for the metrics. */
export interface PoolStats {
  /** Open connections, idle or in use. */
  total: number;
  /** Open connections nobody holds. */
  idle: number;
  /** Queries waiting for a connection. */
  waiting: number;
  /** Size limit of the pool. */
  max: number;
}

/** The pool behind each handle {@link createDatabase} made. */
const pools = new WeakMap<Db, pg.Pool>();

/**
 * Applied migrations moved to the end of the sequence after merging out of order.
 * Keep each entry until upgrades from databases that recorded its old name are unsupported.
 */
const migrationRenames = [{ from: '0902-agent-instructions', to: '0904-agent-instructions' }];

/** Receives errors of idle pooled connections. */
export interface PoolErrorLogger {
  /** Logs a warning with structured fields. */
  warn(message: unknown, fields?: unknown): void;
}

/**
 * Creates the Kysely instance and its connection pool.
 *
 * @remarks
 * A pg client emits `error` when its connection dies (database restart,
 * network cut, `pg_terminate_backend`). Without a listener Node treats it as
 * an uncaught exception and the server exits. The pool listens only while a
 * client is idle (and then re-emits on the pool); a client checked out by a
 * transaction has no listener between two queries. So every client gets its
 * own listener when it connects, and the pool's re-emitted copy is ignored
 * (already logged). The query in flight fails; the pool discards the dead
 * client on release, so the next query opens a new connection, and
 * `/api/health` reports the database again once it answers.
 *
 * @param connectionString - Postgres connection string.
 * @param maxConnections - Pool size.
 * @param logger - Where idle-connection errors are logged.
 * @param log - Kysely's query hook, for query spans (`traceQuery`); none by default.
 * @returns The database handle; call `destroy()` to close the pool.
 */
export function createDatabase(
  connectionString: string,
  maxConnections = 10,
  logger?: PoolErrorLogger,
  log?: LogConfig,
): Db {
  const pool = new pg.Pool({ connectionString, max: maxConnections });
  pool.on('connect', (client) => {
    client.on('error', (error) => {
      logger?.warn('database connection failed; it will be replaced', {
        error: error.message,
      });
    });
  });
  pool.on('error', () => {
    // Re-emitted from an idle client, whose own listener logged it.
  });
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    ...(log === undefined ? {} : { log }),
  });
  pools.set(db, pool);
  return db;
}

/**
 * Reads the connection counts of a handle's pool.
 *
 * @param db - A handle made by {@link createDatabase}.
 * @returns The counts, or null for a handle made elsewhere.
 */
export function poolStats(db: Db): PoolStats | null {
  const pool = pools.get(db);
  if (pool === undefined) return null;
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    max: pool.options.max,
  };
}

async function renameAppliedMigrations(db: Db): Promise<void> {
  await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (tx) => {
      const { rows } = await sql<{ exists: boolean }>`
        select to_regclass(${DEFAULT_MIGRATION_TABLE}) is not null as exists
      `.execute(tx);
      if (!rows[0]?.exists) return;

      const table = sql.table(DEFAULT_MIGRATION_TABLE);
      for (const { from, to } of migrationRenames) {
        // Kysely sorts by execution time first. A concurrent UPDATE rechecks
        // the old name after the first transaction commits and skips the row.
        await sql`
          update ${table}
          set name = ${to}, timestamp = (
            select to_char(
              (max(timestamp::timestamptz) at time zone 'UTC') + interval '1 millisecond',
              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
            )
            from ${table}
          )
          where name = ${from}
        `.execute(tx);
      }
    });
}

/**
 * Applies every pending migration.
 *
 * @remarks
 * Kysely's migrator takes a lock table, so several server instances starting
 * together migrate once.
 *
 * @param db - Database handle.
 * @returns Names of the migrations applied by this call.
 * @throws Error when a migration fails (the failing migration is rolled back).
 */
export async function migrateToLatest(db: Db): Promise<string[]> {
  await renameAppliedMigrations(db);
  const migrator = new Migrator({
    db,
    provider: migrationProvider,
    allowUnorderedMigrations: false,
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error !== undefined) {
    const failed = results?.find((result) => result.status === 'Error')?.migrationName;
    const reason = error instanceof Error ? error.message : JSON.stringify(error);
    // Kysely checks for unknown applied migrations inside its Postgres migration lock.
    // It reports this check as an Error without results, before it applies any migration.
    const unknown = /^corrupted migrations: previously executed migration (.+) is missing$/.exec(
      reason,
    )?.[1];
    if (results === undefined && unknown !== undefined) {
      throw new Error(
        `Server ${PRODUCT_VERSION} cannot start: database migration ${unknown} is unknown to this build. ` +
          'Use a server that includes this migration, or restore a compatible backup before downgrading.',
        { cause: error },
      );
    }
    throw new Error(`Migration ${failed ?? '(unknown)'} failed: ${reason}`, {
      cause: error,
    });
  }
  return (results ?? []).map((result) => result.migrationName);
}

/**
 * Adapts a Kysely connection or transaction to pg-boss's `db` option.
 *
 * @remarks
 * Lets a job be enqueued in the same transaction as the rows it refers to, so
 * a crash can never leave a session without its provisioning job.
 *
 * @param db - Connection or transaction to run pg-boss statements on.
 * @returns An object implementing pg-boss's `IDatabase.executeSql`.
 */
export function pgBossAdapter(db: DbOrTx): {
  executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
} {
  return {
    async executeSql(text, values) {
      const result = await db.executeQuery(CompiledQuery.raw(text, values ?? []));
      return { rows: result.rows };
    },
  };
}
