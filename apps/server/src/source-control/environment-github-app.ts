import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GITHUB_COM_API_URL,
  GITHUB_COM_BASE_URL,
  gitHubApiUrl,
} from '@app/protocol';
import { sql } from 'kysely';
import { insertAuditEvent, SYSTEM_ACTOR } from '../audit/audit-record.js';
import type { JsonLogger } from '../common/logger.js';
import type { AppConfig, GitHubAppConfig } from '../config/config.js';
import type { Db, DbOrTx } from '../db/database.js';
import {
  GITHUB_PRIVATE_KEY_SECRET,
  GITHUB_WEBHOOK_SECRET,
} from '../github/github-source-control-kit.js';
import {
  ENVIRONMENT_GITHUB_APP_AREA,
  environmentConnectionImported,
} from './environment-connection.js';
import { lockSourceControlConnections } from './source-control-limits.js';
import type { SourceControlConnectionRecord } from './source-control-records.js';
import type { SourceControlSecrets } from './source-control-secrets.js';

/**
 * Longest wait for a lock of the import, in milliseconds: another server's
 * import takes milliseconds. The same bounds as the import of the settings.
 */
export const GITHUB_APP_IMPORT_LOCK_TIMEOUT_MS = 5000;

/** Longest run of one statement of the import, in milliseconds. */
export const GITHUB_APP_IMPORT_STATEMENT_TIMEOUT_MS = 10_000;

/**
 * Returns the base URL a stored connection needs to reach the GitHub of the
 * environment's App.
 *
 * @remarks
 * A stored connection derives its API address from its base URL
 * (`gitHubApiUrl`), while the variables give the two separately
 * (`ORCH_GITHUB_HOST`, `ORCH_GITHUB_API_URL`). The App can only be imported
 * when the two agree: github.com with its public API, or a GitHub
 * Enterprise Server with `/api/v3` on the same host.
 *
 * @param app - The host and API address of the environment's App.
 * @returns The base URL, or null when no stored connection reaches that API.
 */
export function storedGitHubBaseUrl(app: Pick<GitHubAppConfig, 'host' | 'apiUrl'>): string | null {
  if (`https://${app.host}` === GITHUB_COM_BASE_URL) {
    return app.apiUrl === GITHUB_COM_API_URL ? GITHUB_COM_BASE_URL : null;
  }
  for (const scheme of ['https', 'http']) {
    const baseUrl = `${scheme}://${app.host}`;
    if (gitHubApiUrl(baseUrl) === app.apiUrl) return baseUrl;
  }
  return null;
}

/**
 * What an operator may remove once the App is imported. `ORCH_GIT_HOST=github`
 * is named with the `ORCH_GITHUB_*` variables: left alone, it makes the
 * server ask for an App id and key at start.
 */
const REMOVABLE_VARIABLES =
  'the ORCH_GITHUB_* variables can be removed (with ORCH_GIT_HOST=github, if it is set)';

/**
 * Makes the server forget the GitHub App of its environment: once it is
 * imported, the readers of the configuration that do not go through the
 * connections (the egress rules, the host check of other providers) see
 * none, so variables left in the secrets file no longer count.
 *
 * @remarks
 * What serves the connection itself is decided from Postgres at each call
 * ({@link environmentConnectionImported}); this only keeps the rest of the
 * process consistent with it. The App's secrets stay registered for
 * redaction.
 * @param config - The configuration, changed in place.
 */
function forget(config: AppConfig): void {
  config.gitHost = { provider: 'none' };
}

/**
 * Imports the GitHub App of the server's environment (`ORCH_GITHUB_*`) as a
 * stored source control connection, once.
 *
 * @remarks
 * The connection keeps its id (`ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID`),
 * so the grants, projects and pull requests that name it keep working, and
 * its identity (provider, host, App id) does not change. Its private key and
 * webhook secret are sealed like those of any connection, and what the last
 * check established (name, installations, status) is copied.
 *
 * - Without an encryption key nothing can be sealed: nothing is imported,
 *   the variables keep working, and a warning says what is missing.
 * - When `ORCH_GITHUB_API_URL` is not the API a stored connection uses for
 *   `ORCH_GITHUB_HOST` ({@link storedGitHubBaseUrl}), nothing is imported,
 *   the variables keep working, and a warning says so.
 * - Once imported, the variables are ignored for good, and the server never
 *   touches the operator's secrets file. Variables still set are reported at
 *   each start; removing the imported connection does not bring it back.
 *
 * Messages and audit events name the variables and the connection, never a
 * value.
 * @param input - Database, configuration (its git host is cleared once
 *   imported), logger, the secret store, and the reader of the environment's
 *   connection as the provider's kit describes it.
 * @returns True when the connection was imported by this call.
 * @throws Error when the database refuses a statement or a lock is not
 *   granted in time (the transaction sets its own lock and statement
 *   timeouts); nothing is written then, and the variables keep working.
 */
export async function importEnvironmentGitHubApp(input: {
  db: Db;
  config: AppConfig;
  logger: Pick<JsonLogger, 'warn'>;
  secrets: SourceControlSecrets;
  environmentRecord: (db: DbOrTx) => Promise<SourceControlConnectionRecord | null>;
  /** Longest wait for a lock, in milliseconds; `GITHUB_APP_IMPORT_LOCK_TIMEOUT_MS` by default. */
  lockTimeoutMs?: number;
  /** Longest run of one statement, in milliseconds; `GITHUB_APP_IMPORT_STATEMENT_TIMEOUT_MS` by default. */
  statementTimeoutMs?: number;
}): Promise<boolean> {
  const { db, config, logger } = input;
  const app = config.gitHost.provider === 'github' ? config.gitHost.github : null;
  // No App in the environment: nothing to import, and nothing to ignore.
  if (app === null) return false;
  const baseUrl = storedGitHubBaseUrl(app);
  const outcome = await db.transaction().execute(async (tx) => {
    // The pool sets no timeout, and this runs before the server listens:
    // every statement here, the first read of the marker included, fails
    // rather than wait for a session that keeps a lock.
    await sql`
      select set_config('lock_timeout', ${String(input.lockTimeoutMs ?? GITHUB_APP_IMPORT_LOCK_TIMEOUT_MS)}, true),
        set_config('statement_timeout', ${String(input.statementTimeoutMs ?? GITHUB_APP_IMPORT_STATEMENT_TIMEOUT_MS)}, true)
    `.execute(tx);
    if (await environmentConnectionImported(tx)) return 'ignored' as const;
    if (!input.secrets.available) return 'no_key' as const;
    if (baseUrl === null) return 'unreachable' as const;
    await sql`
      select pg_advisory_xact_lock(hashtextextended(${ENVIRONMENT_GITHUB_APP_AREA}, 0))
    `.execute(tx);
    // Another server of the installation imported it meanwhile.
    if (await environmentConnectionImported(tx)) return 'imported' as const;
    // The environment's App was never counted in the limit of connections:
    // importing it is not refused for that limit, and its row is left out
    // of the count afterwards (`countActiveConnections`).
    await lockSourceControlConnections(tx);
    const record = await input.environmentRecord(tx);
    if (record === null) return 'no_record' as const;
    await tx
      .insertInto('source_control_connections')
      .values({
        id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
        provider: record.provider,
        vcs: record.vcs,
        base_url: baseUrl,
        display_name: record.displayName,
        status: record.status,
        status_reason: record.statusReason,
        status_message: record.statusMessage,
        details: JSON.stringify(record.details),
        capabilities: JSON.stringify(record.capabilities),
        limitations: JSON.stringify(record.limitations),
        reach: record.reach === null ? null : JSON.stringify(record.reach),
        created_by: null,
        checked_at: record.checkedAt,
      })
      .execute();
    await input.secrets.put(
      tx,
      ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
      GITHUB_PRIVATE_KEY_SECRET,
      app.privateKey,
    );
    if (app.webhookSecret !== null) {
      await input.secrets.put(
        tx,
        ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
        GITHUB_WEBHOOK_SECRET,
        app.webhookSecret,
      );
    }
    await insertAuditEvent(tx, {
      action: 'source_control.connection_create',
      actor: SYSTEM_ACTOR,
      target: { kind: 'source_control_connection', id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID },
      outcome: 'success',
      metadata: { provider: 'github', result: 'created', importedFrom: 'ORCH_GITHUB_*' },
    });
    await tx
      .insertInto('installation_settings_imports')
      .values({ area: ENVIRONMENT_GITHUB_APP_AREA })
      .execute();
    return 'done' as const;
  });
  const about = { appId: app.appId, host: app.host };
  switch (outcome) {
    case 'no_key':
      logger.warn(
        'the GitHub App of the environment was not imported: the server has no encryption key to seal its private key with, so the ORCH_GITHUB_* variables keep working',
        { ...about, missing: 'ORCH_ENVIRONMENT_KEY' },
      );
      return false;
    case 'unreachable':
      logger.warn(
        'the GitHub App of the environment was not imported: ORCH_GITHUB_API_URL is not the API address a connection uses for ORCH_GITHUB_HOST, so the ORCH_GITHUB_* variables keep working',
        about,
      );
      return false;
    case 'no_record':
      return false;
    case 'ignored':
      logger.warn(
        `the GitHub App of the environment is ignored: it was imported, Settings › Source control holds it now, and ${REMOVABLE_VARIABLES}`,
        about,
      );
      break;
    case 'done':
      logger.warn(
        `the GitHub App of the environment was imported: it is a connection in Settings › Source control now, and ${REMOVABLE_VARIABLES}`,
        about,
      );
      break;
    case 'imported':
      break;
  }
  forget(config);
  return outcome === 'done';
}
