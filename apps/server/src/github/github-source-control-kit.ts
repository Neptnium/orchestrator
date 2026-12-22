import { Inject, Injectable } from '@nestjs/common';
import {
  APP_SLUG,
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type GitHubInstallation,
  gitHubApiUrl,
  gitHubAppInstallUrl,
  HttpsUrlSchema,
  MAX_GITHUB_INSTALLATIONS,
  MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH,
  SOURCE_CONTROL_CAPABILITIES,
  type SourceControlAccountReach,
  type SourceControlConnectionStatus,
  type SourceControlLimitation,
  type SourceControlRepositoryInventory,
} from '@app/protocol';
import { type ColumnType, sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { SealedValueError } from '../environment/environment-cipher.js';
import {
  GIT_HOST_PROVIDER,
  GitHostError,
  type GitHostProvider,
} from '../git-host/git-host-provider.js';
import { environmentConnectionImported } from '../source-control/environment-connection.js';
import type { SourceControlProviderKit } from '../source-control/source-control-kit.js';
import type { SourceControlConnectionRecord } from '../source-control/source-control-records.js';
import {
  SourceControlSecrets,
  unreadableSecretStatus,
} from '../source-control/source-control-secrets.js';
import { GitHubAppClient, type GitHubAppInstallation } from './github-app-client.js';
import { parseAppPrivateKey } from './github-app-key.js';
import { GitHubGitHostProvider } from './github-git-host-provider.js';

/** Name of the sealed private key of a GitHub App connection. */
export const GITHUB_PRIVATE_KEY_SECRET = 'private_key';

/** Name of the sealed webhook secret of a GitHub App connection. */
export const GITHUB_WEBHOOK_SECRET = 'webhook_secret';

/** Name of the sealed OAuth client secret of a GitHub App connection (kept, not used yet). */
export const GITHUB_CLIENT_SECRET = 'client_secret';

/** How long one check of a GitHub App may take, in milliseconds. */
const CHECK_TIMEOUT_MS = 60_000;

/** What a check of a GitHub App established. */
export interface GitHubCheckResult {
  status: SourceControlConnectionStatus;
  statusReason: string | null;
  statusMessage: string | null;
  /** `details` without `provider`; null to keep the previous ones (a failed check). */
  details: Record<string, unknown> | null;
  /** The reach; undefined to keep the previous one (a failed check). */
  reach?: SourceControlAccountReach[] | null;
}

/** Latest observation of a configured GitHub App, shared by every replica. */
export interface GitHubEnvironmentChecksTable {
  app_id: string;
  api_url: string;
  checked_at: ColumnType<Date, Date, Date>;
  observation: ColumnType<GitHubCheckResult, string, string>;
}

/**
 * Returns the capabilities and limitations of a GitHub App connection.
 *
 * @param hasWebhookSecret - Whether the server holds the App's webhook secret.
 * @returns Every GitHub capability, `webhooks` only with a secret, and its
 *   limitation otherwise (`webhook_secret_missing`).
 */
export function gitHubCapabilities(hasWebhookSecret: boolean): {
  capabilities: string[];
  limitations: SourceControlLimitation[];
} {
  return hasWebhookSecret
    ? { capabilities: [...SOURCE_CONTROL_CAPABILITIES], limitations: [] }
    : {
        capabilities: SOURCE_CONTROL_CAPABILITIES.filter((capability) => capability !== 'webhooks'),
        limitations: [
          {
            capability: 'webhooks',
            reason: 'webhook_secret_missing',
            message: 'The server holds no webhook secret for this App: it polls GitHub instead',
          },
        ],
      };
}

/**
 * Keeps a page URL only when it is an `https` URL, as the connection's
 * schema requires.
 *
 * @param url - A URL GitHub reported, or null.
 * @returns The URL, or null.
 */
function httpsOrNull(url: string | null | undefined): string | null {
  if (url === null || url === undefined) return null;
  return HttpsUrlSchema.safeParse(url).success ? url : null;
}

/**
 * Builds the details of a GitHub connection from what GitHub said.
 *
 * @param input - The App and its installations.
 * @returns `details` without `provider`.
 */
export function gitHubDetails(input: {
  appId: string;
  slug: string | null;
  name: string | null;
  owner: string | null;
  htmlUrl: string | null;
  installations: readonly GitHubAppInstallation[];
}): Record<string, unknown> {
  const htmlUrl = httpsOrNull(input.htmlUrl);
  const installations: GitHubInstallation[] = input.installations
    .slice(0, MAX_GITHUB_INSTALLATIONS)
    .map((installation) => ({
      id: installation.id,
      account: { login: installation.account.slice(0, 100), type: installation.accountType },
      repositorySelection: installation.repositorySelection,
      suspended: installation.suspended,
      manageUrl: httpsOrNull(installation.htmlUrl),
    }));
  return {
    appId: input.appId.slice(0, 100),
    slug: input.slug?.slice(0, 100) ?? null,
    name: input.name?.slice(0, 100) ?? null,
    owner: input.owner?.slice(0, 100) ?? null,
    htmlUrl,
    installUrl: htmlUrl === null ? null : gitHubAppInstallUrl(htmlUrl),
    installations,
  };
}

/**
 * The GitHub kit of the source control registry: the App of the
 * `ORCH_GITHUB_*` variables as a read-only connection, the clients of the
 * Apps connected from the settings, and the check of every GitHub App.
 *
 * @remarks
 * The environment's App has no editable connection row. Its last provider
 * observation is shared in Postgres. Until the first check its reach is
 * unknown (null), so it ranks as reaching every repository of its host.
 */
@Injectable()
export class GitHubSourceControlKit implements SourceControlProviderKit {
  readonly provider = 'github' as const;
  private readonly logger: JsonLogger;
  private readonly startedAt = new Date();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlSecrets) private readonly secretStore: SourceControlSecrets,
    @Inject(GIT_HOST_PROVIDER) private readonly environmentGit: GitHostProvider,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('github');
  }

  /**
   * The App of the `ORCH_GITHUB_*` variables, when they configure one.
   *
   * @param db - Connection or transaction of the registry read.
   * @returns Zero or one connection.
   */
  async environmentConnections(db: DbOrTx): Promise<readonly SourceControlConnectionRecord[]> {
    if (this.config.gitHost.provider !== 'github') return [];
    const { appId, apiUrl, host, webhookSecret } = this.config.gitHost.github;
    const observed = await this.environmentCheck(db, appId, apiUrl);
    const checked = observed?.observation;
    const details =
      checked?.details ??
      gitHubDetails({
        appId,
        slug: null,
        name: null,
        owner: null,
        htmlUrl: null,
        installations: [],
      });
    const name = typeof details.name === 'string' ? details.name : null;
    return [
      {
        id: ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
        provider: 'github',
        vcs: 'git',
        source: 'environment',
        baseUrl: `https://${host}`,
        repositoryHost: host,
        apiUrl,
        displayName: name ?? `GitHub App ${appId}`.slice(0, 100),
        status: checked?.status ?? 'connected',
        statusReason: checked?.statusReason ?? null,
        statusMessage: checked?.statusMessage ?? null,
        details,
        ...gitHubCapabilities(webhookSecret !== null),
        reach: checked?.reach ?? null,
        createdBy: null,
        createdAt: this.startedAt,
        updatedAt: this.startedAt,
        checkedAt: observed?.checked_at ?? null,
      },
    ];
  }

  /**
   * Builds the client of a GitHub App connection.
   *
   * @param record - The connection.
   * @returns Its `GitHostProvider`.
   * @throws SealedValueError when its key does not open; Error when it has
   *   no key or no App id.
   */
  build(record: SourceControlConnectionRecord): Promise<GitHostProvider> {
    // The environment's App: the client of the `ORCH_GITHUB_*` variables.
    if (record.source === 'environment') return Promise.resolve(this.environmentGit);
    return this.buildStored(record);
  }

  /**
   * Lists repositories on active installations using metadata-only tokens held on the server.
   * @param record - The environment or stored GitHub App.
   * @param signal - Aborts the provider calls.
   * @returns Names visible through the App's installations.
   */
  async listRepositories(
    record: SourceControlConnectionRecord,
    signal: AbortSignal,
  ): Promise<SourceControlRepositoryInventory> {
    const appId = typeof record.details.appId === 'string' ? record.details.appId : null;
    const key =
      record.source === 'environment' && this.config.gitHost.provider === 'github'
        ? this.config.gitHost.github.privateKey
        : await this.secretStore.get(this.db, record.id, GITHUB_PRIVATE_KEY_SECRET);
    if (appId === null || key === null)
      throw new GitHostError('not_configured', 'GitHub App is unavailable');
    const client = this.appClient(appId, record.apiUrl, key);
    const installations = (await client.listInstallations(signal)).filter(
      ({ suspended }) => !suspended,
    );
    const repositories: string[] = [];
    let truncated = installations.length > MAX_GITHUB_INSTALLATIONS;
    for (const installation of installations.slice(0, MAX_GITHUB_INSTALLATIONS)) {
      const names = await client.listInstallationRepositories(installation.id, signal);
      if (names === null) truncated = true;
      else repositories.push(...names.map((name) => `${installation.account}/${name}`));
    }
    return { repositories, truncated };
  }

  /**
   * Asks GitHub about a GitHub App connection and stores the answer.
   *
   * @param connectionId - The connection (stored, or the environment's).
   * @param signal - Aborts the calls.
   */
  async check(connectionId: string, signal?: AbortSignal): Promise<void> {
    const bounded =
      signal === undefined
        ? AbortSignal.timeout(CHECK_TIMEOUT_MS)
        : AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]);
    // Once imported as a stored connection (`importEnvironmentGitHubApp`),
    // the environment's App is checked like any other, from its row.
    if (
      connectionId === ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID &&
      !(await environmentConnectionImported(this.db))
    ) {
      if (this.config.gitHost.provider !== 'github') return;
      const { appId, apiUrl, privateKey } = this.config.gitHost.github;
      await this.db.transaction().execute(async (tx) => {
        const key = JSON.stringify(['orch.github.environment', appId, apiUrl]);
        const claim = await sql<{ locked: boolean }>`
          select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as locked
        `.execute(tx);
        if (claim.rows[0]?.locked !== true) return;
        const previous = (await this.environmentCheck(tx, appId, apiUrl))?.observation;
        const result = await this.inspect(
          { appId, apiUrl, privateKey: () => Promise.resolve(privateKey) },
          previous?.statusReason ?? null,
          bounded,
        );
        signal?.throwIfAborted();
        const observation = JSON.stringify({
          ...result,
          details: result.details ?? previous?.details ?? null,
          reach: result.reach === undefined ? (previous?.reach ?? null) : result.reach,
        });
        const checkedAt = new Date();
        await tx
          .insertInto('github_environment_checks')
          .values({ app_id: appId, api_url: apiUrl, checked_at: checkedAt, observation })
          .onConflict((conflict) =>
            conflict
              .columns(['app_id', 'api_url'])
              .doUpdateSet({ checked_at: checkedAt, observation }),
          )
          .execute();
      });
      return;
    }
    const row = await this.db
      .selectFrom('source_control_connections')
      .selectAll()
      .where('id', '=', connectionId)
      .where('provider', '=', 'github')
      .executeTakeFirst();
    if (row === undefined) return;
    const appId = typeof row.details.appId === 'string' ? row.details.appId : '';
    const result = await this.inspect(
      {
        appId,
        apiUrl: gitHubApiUrl(row.base_url),
        privateKey: async () => {
          const key = await this.secretStore.get(this.db, row.id, GITHUB_PRIVATE_KEY_SECRET);
          if (key === null) throw new SealedValueError('unknown_key');
          return key;
        },
      },
      row.status_reason,
      bounded,
    );
    await this.storeCheck(row.id, result);
  }

  private environmentCheck(db: DbOrTx, appId: string, apiUrl: string) {
    return db
      .selectFrom('github_environment_checks')
      .select(['checked_at', 'observation'])
      .where('app_id', '=', appId)
      .where('api_url', '=', apiUrl)
      .executeTakeFirst();
  }

  /**
   * Stores what a check established on a connection's row. `updated_at` is
   * left alone: the connection's client stays cached.
   *
   * @param connectionId - The connection.
   * @param result - What the check established.
   */
  async storeCheck(connectionId: string, result: GitHubCheckResult): Promise<void> {
    const hasWebhookSecret =
      (await this.db
        .selectFrom('source_control_secrets')
        .select('name')
        .where('connection_id', '=', connectionId)
        .where('name', '=', GITHUB_WEBHOOK_SECRET)
        .executeTakeFirst()) !== undefined;
    const { capabilities, limitations } = gitHubCapabilities(hasWebhookSecret);
    await this.db
      .updateTable('source_control_connections')
      .set({
        status: result.status,
        status_reason: result.statusReason,
        status_message: result.statusMessage,
        capabilities: JSON.stringify(capabilities),
        limitations: JSON.stringify(limitations),
        checked_at: sql<Date>`now()`,
        ...(result.details === null ? {} : { details: JSON.stringify(result.details) }),
        ...(result.reach === undefined ? {} : { reach: JSON.stringify(result.reach) }),
      })
      .where('id', '=', connectionId)
      .execute();
  }

  /**
   * Reads an App and its installations from GitHub.
   *
   * @param app - Its id, API and a way to get its key.
   * @param previousReason - The status reason before the check (kept for a
   *   pending installation request).
   * @param signal - Aborts the calls.
   * @returns What the check established; never throws for GitHub's failures.
   */
  private async inspect(
    app: { appId: string; apiUrl: string; privateKey: () => Promise<string> },
    previousReason: string | null,
    signal: AbortSignal,
  ): Promise<GitHubCheckResult> {
    try {
      const client = this.appClient(app.appId, app.apiUrl, await app.privateKey());
      const info = await client.getApp(signal);
      const installations = await client.listInstallations(signal);
      const reach: SourceControlAccountReach[] = [];
      for (const installation of installations) {
        if (installation.suspended) continue;
        reach.push({
          account: installation.account,
          repositories:
            installation.repositorySelection === 'all'
              ? 'all'
              : await client.listInstallationRepositories(installation.id, signal),
        });
      }
      const installed = reach.length > 0;
      return {
        status: installed ? 'connected' : 'action_required',
        statusReason: installed
          ? null
          : previousReason === 'install_requested' && installations.length === 0
            ? 'install_requested'
            : 'install_required',
        statusMessage: null,
        details: gitHubDetails({ ...info, appId: app.appId, installations }),
        reach,
      };
    } catch (error) {
      if (error instanceof SealedValueError) {
        const unreadable = unreadableSecretStatus(error);
        return {
          status: 'error',
          statusReason: unreadable.reason,
          statusMessage: unreadable.message,
          details: null,
        };
      }
      const message =
        error instanceof Error
          ? secrets.redact(error.message).slice(0, MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH)
          : 'unknown error';
      this.logger.warn('github app check failed', { appId: app.appId, message });
      const rejected = error instanceof GitHostError && error.kind === 'unauthorized';
      return {
        status: 'error',
        statusReason: rejected ? 'credentials_rejected' : 'host_unavailable',
        statusMessage: message,
        details: null,
      };
    }
  }

  private appClient(appId: string, apiUrl: string, privateKey: string): GitHubAppClient {
    return new GitHubAppClient({
      appId,
      privateKey: parseAppPrivateKey(privateKey),
      apiUrl,
      userAgent: `${APP_SLUG}-server`,
      redact: (text) => secrets.redact(text),
      registerSecret: (value, expiresAt) => {
        if (expiresAt === null) secrets.add(value);
        else secrets.addExpiring(value, expiresAt);
      },
    });
  }

  private async buildStored(record: SourceControlConnectionRecord): Promise<GitHostProvider> {
    const appId = typeof record.details.appId === 'string' ? record.details.appId : null;
    const key = await this.secretStore.get(this.db, record.id, GITHUB_PRIVATE_KEY_SECRET);
    if (appId === null || key === null) {
      throw new Error('The GitHub App connection has no App id or private key');
    }
    return new GitHubGitHostProvider({
      appId,
      privateKey: parseAppPrivateKey(key),
      apiUrl: record.apiUrl,
      host: record.repositoryHost,
      userAgent: `${APP_SLUG}-server`,
      logger: this.logger,
      redact: (text) => secrets.redact(text),
      registerSecret: (token, expiresAt) => {
        secrets.addExpiring(token, expiresAt);
      },
    });
  }
}
