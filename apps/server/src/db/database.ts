import { CompiledQuery, Kysely, type LogConfig, PostgresDialect, type Transaction } from 'kysely';
import { type Migration, Migrator } from 'kysely/migration';
import pg from 'pg';
import * as initial from './migrations/0001-initial.js';
import * as sandboxCleanup from './migrations/0002-sandbox-cleanup.js';
import * as loginAttempts from './migrations/0003-login-attempts.js';
import * as composer from './migrations/0004-composer.js';
import * as projects from './migrations/0005-projects.js';
import * as blobDeletions from './migrations/0006-blob-deletions.js';
import * as setup from './migrations/0007-setup.js';
import * as usage from './migrations/0008-usage.js';
import * as notifications from './migrations/0009-notifications.js';
import * as reviews from './migrations/0010-reviews.js';
import * as git from './migrations/0011-git.js';
import * as orchestrator from './migrations/0012-orchestrator.js';
import * as pullRequests from './migrations/0013-pull-requests.js';
import * as historyBudget from './migrations/0014-history-budget.js';
import * as modelCatalogPerUser from './migrations/0015-model-catalog-per-user.js';
import * as sessionProjection from './migrations/0016-f19-session-projection.js';
import * as settings from './migrations/0017-settings.js';
import * as attachmentsRetention from './migrations/0018-attachments-retention.js';
import * as automationsArtifacts from './migrations/0019-automations-artifacts.js';
import * as sandboxVolumeCaps from './migrations/0020-sandbox-volume-caps.js';
import * as runnerTokenScopes from './migrations/0021-runner-token-scopes.js';
import * as sandboxCredentialKey from './migrations/0022-agent-credential-keys.js';
import * as sourceControlConnections from './migrations/0023-source-control-connections.js';
import * as gitHubManifests from './migrations/0024-source-control-github-manifests.js';
import * as gitlab from './migrations/0025-gitlab.js';
import * as modelGateway from './migrations/0026-model-gateway.js';
import * as agentAccounts from './migrations/0905-agent-accounts.js';
import type { Database } from './schema.js';

/** Injection token of the shared Kysely instance. */
export const DATABASE = Symbol('DATABASE');

/** The Kysely instance type used across the server. */
export type Db = Kysely<Database>;

/** A Kysely transaction on the server database. */
export type Tx = Transaction<Database>;

/** A connection or a transaction: functions that write take either. */
export type DbOrTx = Db | Tx;

/**
 * Every migration, in order.
 *
 * @remarks
 * A static list rather than a directory scan, so migrations work the same
 * from `src` (tests), from `dist` (production) and inside any bundle.
 */
export const MIGRATIONS: Readonly<Record<string, Migration>> = {
  '0001-initial': initial,
  '0002-sandbox-cleanup': sandboxCleanup,
  '0003-login-attempts': loginAttempts,
  '0004-composer': composer,
  '0005-projects': projects,
  '0006-blob-deletions': blobDeletions,
  '0007-setup': setup,
  '0008-usage': usage,
  '0009-notifications': notifications,
  '0010-reviews': reviews,
  '0011-git': git,
  '0012-orchestrator': orchestrator,
  '0013-pull-requests': pullRequests,
  '0014-history-budget': historyBudget,
  '0015-model-catalog-per-user': modelCatalogPerUser,
  '0016-f19-session-projection': sessionProjection,
  '0017-settings': settings,
  '0018-attachments-retention': attachmentsRetention,
  '0019-automations-artifacts': automationsArtifacts,
  '0020-sandbox-volume-caps': sandboxVolumeCaps,
  '0021-runner-token-scopes': runnerTokenScopes,
  '0022-agent-credential-keys': sandboxCredentialKey,
  '0023-source-control-connections': sourceControlConnections,
  '0024-source-control-github-manifests': gitHubManifests,
  '0025-gitlab': gitlab,
  '0026-model-gateway': modelGateway,
  '0905-agent-accounts': agentAccounts,
};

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
  const migrator = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(MIGRATIONS) },
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error !== undefined) {
    const failed = results?.find((result) => result.status === 'Error')?.migrationName;
    const reason = error instanceof Error ? error.message : JSON.stringify(error);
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
