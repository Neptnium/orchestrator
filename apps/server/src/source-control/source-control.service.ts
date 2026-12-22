import { Inject, Injectable } from '@nestjs/common';
import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  GITLAB_EXTERNAL_BOT_OAUTH_SCOPES,
  GITLAB_OAUTH_CALLBACK_PATH,
  GITLAB_OAUTH_SCOPES,
  repositoryFromPath,
  SOURCE_CONTROL_PROVIDER_PROFILES,
  type SourceControlConnection,
  type SourceControlErrorCode,
  type SourceControlOptions,
  type SourceControlRepositoryInventory,
  SOURCE_CONTROL_ERROR_HTTP_STATUS,
} from '@app/protocol';
import type { HttpException } from '@nestjs/common';
import { sql } from 'kysely';
import type { JobWithMetadata } from 'pg-boss';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { environmentConnectionImported } from './environment-connection.js';
import { importEnvironmentGitHubApp } from './environment-github-app.js';
import {
  type SourceControlConnectionRecord,
  toSourceControlConnection,
} from './source-control-records.js';
import { SourceControlRegistry } from './source-control-registry.js';
import {
  SANDBOX_TOKEN_REVOCATIONS,
  type SandboxTokenRevocations,
} from './sandbox-token-revocations.js';
import { SourceControlSecrets } from './source-control-secrets.js';
import { deleteSourceControlStates, pruneSourceControlStates } from './source-control-states.js';

/** A connection is checked by the periodic scan when its last check is older than this, in milliseconds. */
export const SOURCE_CONTROL_CHECK_INTERVAL_MS = 55 * 60 * 1000;

/**
 * How long a credential request whose outcome is not recorded yet
 * (`pending`) keeps its connection's secrets, in milliseconds: the life of a
 * token (an hour on GitHub). A request that never completes (the server
 * stopped in between) stops counting then.
 */
export const PENDING_ISSUANCE_MS = 60 * 60 * 1000;

/**
 * How long the cleanup of a removed connection retries the revocation of its
 * provider grant before it deletes the secrets anyway, in milliseconds.
 */
export const GRANT_REVOCATION_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Builds the error of a source control route (`SourceControlApiError`).
 *
 * @param code - The error code; its HTTP status comes from the protocol.
 * @param message - Text for the admin; never a secret.
 * @returns The exception to throw.
 */
export function sourceControlError(code: SourceControlErrorCode, message: string): HttpException {
  return apiError(SOURCE_CONTROL_ERROR_HTTP_STATUS[code], message, { code });
}

/**
 * The generic side of source control connections: what the routes under
 * `/api/source-control/connections` answer, removal, and the background
 * work (hourly checks, cleanup of removed connections).
 *
 * @remarks
 * Provider-specific work goes to the provider's kit through the registry.
 * Every decision is read from Postgres (and the environment's App): nothing
 * here keeps state between calls.
 */
@Injectable()
export class SourceControlService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(SourceControlSecrets) private readonly secrets: SourceControlSecrets,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SANDBOX_TOKEN_REVOCATIONS) private readonly revocations: SandboxTokenRevocations,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('source-control');
  }

  /**
   * Imports the environment's GitHub App as a stored connection, once, then
   * registers the job handlers. Call after `JobsService.start`.
   */
  async start(): Promise<void> {
    await this.importEnvironmentApp();
    await this.jobs.work('source_control.check', (data, job) => this.runCheck(data, job));
    await this.jobs.work('source_control.cleanup', (data) => this.runCleanup(data));
  }

  /**
   * Imports the GitHub App of the `ORCH_GITHUB_*` variables
   * ({@link importEnvironmentGitHubApp}). A failure never stops the start:
   * it is logged, the variables keep working, and the next start tries again.
   */
  private async importEnvironmentApp(): Promise<void> {
    try {
      const imported = await importEnvironmentGitHubApp({
        db: this.db,
        config: this.config,
        logger: this.logger,
        secrets: this.secrets,
        environmentRecord: async (db) => {
          const records = await this.registry.kit('github')?.environmentConnections?.(db);
          return records?.find(({ id }) => id === ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID) ?? null;
        },
      });
      if (imported) {
        // The client built from the variables is not the stored connection's.
        this.registry.forget(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID);
        await this.jobs.send('source_control.check', {
          connectionId: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
        });
      }
    } catch (error) {
      this.logger.warn(
        'the GitHub App of the environment could not be imported; the ORCH_GITHUB_* variables keep working and the next start tries again',
        { error: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  /**
   * What the settings page needs before it starts a connection.
   *
   * @param publicOrigin - The browser-facing origin of the server.
   * @returns The options.
   */
  options(publicOrigin: string): SourceControlOptions {
    const providers = Object.entries(SOURCE_CONTROL_PROVIDER_PROFILES)
      .filter(([provider]) => this.registry.kit(provider) !== null)
      .map(([provider, profile]) => ({
        provider,
        label: profile.label,
        vcs: profile.vcs,
        capabilities: [...profile.capabilities],
        defaultBaseUrl: profile.defaultBaseUrl,
        connectMethod: profile.connectMethod,
      }));
    return {
      publicOrigin,
      encryptionAvailable: this.secrets.available,
      providers,
      github: { webhooks: publicOrigin.startsWith('https:') },
      gitlab: {
        redirectUri: `${publicOrigin}${GITLAB_OAUTH_CALLBACK_PATH}`,
        scopes: [...GITLAB_OAUTH_SCOPES],
        externalBotScopes: [...GITLAB_EXTERNAL_BOT_OAUTH_SCOPES],
      },
    };
  }

  /**
   * Lists the connections in use, the environment's included, oldest first.
   *
   * @returns The connections. One that does not fit the schema (a bug) is
   *   left out and logged rather than shown.
   */
  async list(): Promise<SourceControlConnection[]> {
    const records = await this.registry.connections();
    return records.flatMap((record) => {
      const connection = this.toDto(record);
      return connection === null ? [] : [connection];
    });
  }

  /**
   * Reads one connection in use.
   *
   * @param id - Connection id.
   * @returns The connection.
   * @throws HttpException 404 `not_found` when there is none (or it was removed).
   */
  async get(id: string): Promise<SourceControlConnection> {
    const record = await this.registry.connection(id);
    const connection = record === null ? null : this.toDto(record);
    if (connection === null) throw sourceControlError('not_found', 'No such connection');
    return connection;
  }

  /**
   * Reads a connection's live repository inventory for an instance admin.
   * @param id - Connection id.
   * @returns Canonical repository names visible to the provider.
   */
  async repositories(id: string): Promise<SourceControlRepositoryInventory> {
    const record = await this.registry.connection(id);
    if (record === null) throw sourceControlError('not_found', 'No such connection');
    const kit = this.registry.kit(record.provider);
    if (record.status !== 'connected' || kit?.listRepositories === undefined)
      return { repositories: [], truncated: false };
    try {
      const { repositories, truncated } = await kit.listRepositories(
        record,
        AbortSignal.timeout(15_000),
      );
      const names = new Map<string, string>();
      for (const name of repositories) {
        if (repositoryFromPath(name) !== null) names.set(name.toLowerCase(), name);
      }
      return { repositories: [...names.values()].sort(), truncated };
    } catch (error) {
      if (error instanceof GitHostError && error.kind === 'rate_limited')
        throw sourceControlError(
          'rate_limited',
          'The provider limited repository listing. Try again later.',
        );
      throw sourceControlError(
        'host_unavailable',
        'Could not list repositories from the source-control provider.',
      );
    }
  }

  /**
   * Asks the provider about a connection now, then reads it.
   *
   * @param id - Connection id.
   * @param signal - Aborts the provider's calls.
   * @returns The connection after the check.
   * @throws HttpException 404 `not_found` when there is none.
   */
  async check(id: string, signal?: AbortSignal): Promise<SourceControlConnection> {
    const record = await this.registry.connection(id);
    if (record === null) throw sourceControlError('not_found', 'No such connection');
    await this.registry.kit(record.provider)?.check(id, signal);
    return this.get(id);
  }

  /**
   * Removes a connection: out of use at once, deleted with its secrets once
   * the sandbox tokens it issued can no longer be used ("Removing a
   * connection").
   *
   * @param id - Connection id.
   * @throws HttpException 409 `environment_managed` for the environment's
   *   App, 404 `not_found` when there is no such connection.
   */
  async remove(id: string): Promise<void> {
    // Once imported, the environment's App is a stored connection like any other.
    if (
      id === ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID &&
      !(await environmentConnectionImported(this.db))
    ) {
      throw sourceControlError(
        'environment_managed',
        'This connection comes from the ORCH_GITHUB_* variables: change them and restart instead',
      );
    }
    const removed = await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .updateTable('source_control_connections')
        .set({ removed_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('removed_at', 'is', null)
        .returning('id')
        .executeTakeFirst();
      if (row === undefined) return false;
      await deleteSourceControlStates(tx, id);
      await tx.deleteFrom('repository_grants').where('connection_id', '=', id).execute();
      // Every token it handed to a sandbox is revoked at once; its grant
      // stays until those revocations are settled.
      await this.revocations.revokeOutstanding(tx, { connectionId: id });
      // The first look once its last token can no longer be used; the scan
      // every 15 minutes covers a lost job.
      const outstanding = await this.outstandingUntil(tx, id);
      await this.jobs.send(
        'source_control.cleanup',
        { connectionId: id },
        {
          db: tx,
          ...(outstanding === null ? {} : { startAfter: outstanding }),
        },
      );
      return true;
    });
    if (!removed) throw sourceControlError('not_found', 'No such connection');
    this.registry.forget(id);
    this.logger.info('source control connection removed', { connectionId: id });
  }

  /**
   * Job handler: checks one connection, or every connection whose last
   * check is older than {@link SOURCE_CONTROL_CHECK_INTERVAL_MS} (and prunes
   * old flow states).
   *
   * @param data - The scan, or one connection.
   * @param job - The attempt, for its signal.
   */
  async runCheck(
    data: JobPayloads['source_control.check'],
    job?: JobWithMetadata<unknown>,
  ): Promise<void> {
    const signal = job?.signal;
    if ('connectionId' in data) {
      const record = await this.registry.connection(data.connectionId);
      if (record !== null) await this.registry.kit(record.provider)?.check(record.id, signal);
      return;
    }
    await pruneSourceControlStates(this.db);
    const due = Date.now() - SOURCE_CONTROL_CHECK_INTERVAL_MS;
    for (const record of await this.registry.connections()) {
      const last = record.checkedAt;
      if (last !== null && last.getTime() > due) continue;
      try {
        await this.registry.kit(record.provider)?.check(record.id, signal);
      } catch (error) {
        this.logger.warn('source control connection check failed', {
          connectionId: record.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Job handler: deletes removed connections whose sandbox tokens are all
   * settled, after revoking their provider grant.
   *
   * @param data - The scan, or one connection.
   * @throws Error when a grant revocation failed within its retry window,
   *   so the job is retried.
   */
  async runCleanup(data: JobPayloads['source_control.cleanup']): Promise<void> {
    const rows = await this.db
      .selectFrom('source_control_connections')
      .select(['id', 'provider', 'removed_at'])
      .where('removed_at', 'is not', null)
      .$if('connectionId' in data, (query) =>
        query.where('id', '=', 'connectionId' in data ? data.connectionId : ''),
      )
      .execute();
    let failure: unknown = null;
    for (const row of rows) {
      if ((await this.outstandingUntil(this.db, row.id)) !== null) continue;
      const kit = this.registry.kit(row.provider);
      if (kit?.revokeGrant !== undefined) {
        try {
          await kit.revokeGrant(row.id);
        } catch (error) {
          const removedAt = row.removed_at?.getTime() ?? 0;
          if (Date.now() - removedAt < GRANT_REVOCATION_RETRY_MS) {
            failure = error;
            continue;
          }
          this.logger.error('provider grant not revoked; deleting the connection anyway', {
            connectionId: row.id,
            provider: row.provider,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await this.db.transaction().execute(async (tx) => {
        await tx
          .deleteFrom('source_control_push_refusals')
          .where('connection_id', '=', row.id)
          .execute();
        // The secrets go with the row (foreign key, on delete cascade).
        await tx.deleteFrom('source_control_connections').where('id', '=', row.id).execute();
      });
      this.registry.forget(row.id);
      this.logger.info('removed source control connection deleted', { connectionId: row.id });
    }
    if (failure !== null) {
      throw failure instanceof Error ? failure : new Error('provider grant revocation failed');
    }
  }

  /**
   * Tells until when a connection's sandbox tokens may still be used.
   *
   * @remarks
   * An issued token, and any token the provider issued and the server
   * recorded (one recorded while it was issued, or one the provider could
   * not revoke), counts until it is settled or its expiry passes. A
   * request still `pending` counts too, until {@link PENDING_ISSUANCE_MS}
   * after it was asked: the provider may be issuing its token right now,
   * and the credential route records it as issued even when the connection
   * was removed meanwhile (it is then never handed out).
   *
   * @param db - Connection or transaction.
   * @param connectionId - The connection.
   * @returns The latest time one of them may still be used, or null when
   *   none is outstanding.
   */
  private async outstandingUntil(db: DbOrTx, connectionId: string): Promise<Date | null> {
    const { rows } = await sql<{ until: Date | null }>`
      select max(until) as until from (
        select coalesce(provider_expires_at, token_expires_at) as until
        from git_credential_issuances
        where connection_id = ${connectionId}
          and (outcome = 'issued' or provider_token_kind is not null)
          and revocation_settled_at is null
          and coalesce(provider_expires_at, token_expires_at) > now()
        union all
        select created_at + make_interval(secs => ${PENDING_ISSUANCE_MS / 1000})
        from git_credential_issuances
        where connection_id = ${connectionId}
          and outcome = 'pending'
          and created_at > now() - make_interval(secs => ${PENDING_ISSUANCE_MS / 1000})
      ) outstanding
    `.execute(db);
    return rows[0]?.until ?? null;
  }

  private toDto(record: SourceControlConnectionRecord): SourceControlConnection | null {
    try {
      return toSourceControlConnection(record);
    } catch (error) {
      this.logger.error('source control connection does not fit its schema; not shown', {
        connectionId: record.id,
        provider: record.provider,
        error: error instanceof Error ? error.message.slice(0, 300) : String(error),
      });
      return null;
    }
  }
}
