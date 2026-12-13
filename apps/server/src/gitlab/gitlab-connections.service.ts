import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  APP_SLUG,
  GITLAB_AUTHORIZATION_STATE_TTL_MS,
  GITLAB_OAUTH_CALLBACK_PATH,
  GITLAB_TOKEN_REFRESH_MARGIN_MS,
  type GitLabAuthorizationStart,
  gitLabAuthorizeUrl,
  type GitLabCallbackQuery,
  type GitLabConnectionDetails,
  GitLabConnectionDetailsSchema,
  type GitLabPushConfinementDecision,
  gitLabPushConfinement,
  MAX_SOURCE_CONTROL_CONNECTIONS,
  MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH,
  type Me,
  type RegisterGitLabRequestSchema,
  repositoryHostOf,
  SOURCE_CONTROL_PROVIDER_PROFILES,
  type SourceControlCallbackErrorCode,
  type SourceControlConnection,
  type SourceControlConnectionStatus,
  type SourceControlErrorCode,
  type SourceControlLimitation,
  type SourceControlRedirectQuery,
} from '@app/protocol';
import { sql } from 'kysely';
import type { z } from 'zod';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { SealedValueError } from '../environment/environment-cipher.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import type { SourceControlProviderKit } from '../source-control/source-control-kit.js';
import {
  countActiveConnections,
  lockSourceControlConnections,
} from '../source-control/source-control-limits.js';
import {
  recordOfRow,
  type SourceControlConnectionRecord,
  toSourceControlConnection,
} from '../source-control/source-control-records.js';
import {
  EncryptionKeyMissingError,
  openConnectionSecret,
  registerSecretForRedaction,
  sealConnectionSecret,
  SourceControlSecrets,
  unreadableSecretStatus,
} from '../source-control/source-control-secrets.js';
import {
  consumeSourceControlState,
  createSourceControlState,
  SourceControlStateLimitError,
} from '../source-control/source-control-states.js';
import { GitLabGitHostProvider, type GitLabTokenSource } from './gitlab-git-host-provider.js';
import {
  createPkcePair,
  exchangeGitLabCode,
  type GitLabOAuthApplication,
  GitLabOAuthError,
  type GitLabTokenGrant,
  refreshGitLabToken,
  revokeGitLabToken,
} from './gitlab-oauth.js';

/*
 * GitLab connections (docs/gitlab.md, docs/protocol.md "GitLab: OAuth
 * application"): registering an OAuth application, the authorization code
 * flow with PKCE, the tokens and their refresh under the connection's row
 * lock, the connection's check, and the GitLab kit the source control
 * registry dispatches to.
 *
 * Secrets of a GitLab connection (`source_control_secrets`, sealed):
 * `application_secret`; `access_token` and `refresh_token`, one value each so
 * the redactor learns each token when the server opens it; `oauth_grant`,
 * the access token's expiry and the redirect URI the grant was made with
 * (GitLab's refresh repeats it, and a background refresh has no request to
 * derive it from).
 */

/** Name of the application secret. */
const APPLICATION_SECRET = 'application_secret';
/** Name of the OAuth access token. */
const ACCESS_TOKEN = 'access_token';
/** Name of the OAuth refresh token. */
const REFRESH_TOKEN = 'refresh_token';
/** Name of the grant's expiry and redirect URI (JSON). */
const OAUTH_GRANT = 'oauth_grant';

/** What a GitLab connection stores in `details`: its `details` without `provider`. */
export type GitLabStoredDetails = Omit<GitLabConnectionDetails, 'provider'>;

/** The schema of {@link GitLabStoredDetails}. */
const StoredDetailsSchema = GitLabConnectionDetailsSchema.omit({ provider: true });

/** The OAuth grant of a connection, opened. */
interface StoredGrant {
  accessToken: string;
  refreshToken: string;
  /** When the access token expires, milliseconds since the epoch. */
  expiresAt: number;
  /** The redirect URI the grant was made with. */
  redirectUri: string;
}

/** A failure of a GitLab route, with its API error code. */
export class GitLabRouteError extends Error {
  /** The code of the answer (`SourceControlApiError.code`). */
  readonly code: SourceControlErrorCode;

  /**
   * Creates the error.
   *
   * @param code - The answer's code.
   * @param message - Text for the admin; never a secret.
   */
  constructor(code: SourceControlErrorCode, message: string) {
    super(message);
    this.name = 'GitLabRouteError';
    this.code = code;
  }
}

/**
 * Lists what a GitLab connection declares from its push decision: every
 * capability of GitLab's profile, `repository_push` only under a
 * confinement, the limitation otherwise.
 *
 * @param decision - `gitLabPushConfinement`'s answer.
 * @returns The capabilities and limitations to store.
 */
export function gitLabCapabilities(decision: GitLabPushConfinementDecision): {
  capabilities: string[];
  limitations: SourceControlLimitation[];
} {
  const all = SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.capabilities;
  if (decision.confinement !== null) return { capabilities: [...all], limitations: [] };
  return {
    capabilities: all.filter((capability) => capability !== 'repository_push'),
    limitations: [
      {
        capability: 'repository_push',
        reason: decision.reason,
        message:
          decision.reason === 'admin_required'
            ? 'Push through External bots needs an administrator who authorized with the admin_mode scope'
            : 'This GitLab is not gitlab.com and push through External bots is off: workers fetch only',
      },
    ],
  };
}

/**
 * Builds the redirect URI of the GitLab OAuth callback on an origin.
 *
 * @param publicOrigin - The server's public origin.
 * @returns `<origin>/api/source-control/gitlab/callback`.
 */
export function gitLabRedirectUri(publicOrigin: string): string {
  return `${publicOrigin.replace(/\/+$/, '')}${GITLAB_OAUTH_CALLBACK_PATH}`;
}

/**
 * GitLab connections: their flows, their tokens, their checks, and the
 * GitLab kit of the source control registry.
 *
 * @remarks
 * Postgres holds everything: each use reads the connection's row and opens
 * its secrets. The only memory is a cache of the current access token per
 * connection, which a restart loses at no cost. A refresh runs under a lock
 * of the connection's row and stores the new pair in that transaction:
 * GitLab invalidates both old tokens when it answers, so two refreshes with
 * the same refresh token would cut the connection.
 */
@Injectable()
export class GitLabConnections implements SourceControlProviderKit {
  readonly provider = 'gitlab' as const;

  private readonly logger: JsonLogger;
  private readonly cachedTokens = new Map<string, { accessToken: string; expiresAt: number }>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SourceControlSecrets) private readonly store: SourceControlSecrets,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('gitlab');
  }

  // --- The kit -------------------------------------------------------------------------

  /**
   * Builds the git operations of a GitLab connection.
   *
   * @param record - The connection.
   * @returns Its provider, acting through the connection's grant.
   */
  build(record: SourceControlConnectionRecord): Promise<GitLabGitHostProvider> {
    return Promise.resolve(this.providerOf(record, true));
  }

  /**
   * Checks a GitLab connection: reads its user and GitLab's version, decides
   * push, and stores the outcome.
   *
   * @param connectionId - The connection.
   * @param signal - Aborts GitLab's calls.
   */
  async check(connectionId: string, signal?: AbortSignal): Promise<void> {
    await this.checkConnection(connectionId, signal);
  }

  /**
   * Revokes the grant of a removed connection (`POST /oauth/revoke` for its
   * access and refresh tokens) before its secrets are deleted.
   *
   * @remarks
   * Under the connection's row lock, the lock a refresh holds while GitLab
   * replaces the pair: a refresh in flight finishes first, and the pair
   * revoked is the current one. Once GitLab confirmed both revocations the
   * stored pair is deleted in the same transaction, so a refresh that comes
   * after finds no grant and asks GitLab nothing. When a revocation fails the
   * transaction rolls back and keeps the pair for the cleanup's next attempt.
   *
   * @param connectionId - The removed connection.
   * @throws GitLabOAuthError when GitLab refuses or fails: the cleanup retries.
   */
  async revokeGrant(connectionId: string): Promise<void> {
    const revoked = await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom('source_control_connections')
        .selectAll()
        .where('id', '=', connectionId)
        .where('provider', '=', 'gitlab')
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return false;
      const grant = await this.readGrant(tx, connectionId);
      if (grant === null) return false;
      const application = await this.application(tx, recordOfRow(row), grant.redirectUri);
      for (const token of [grant.accessToken, grant.refreshToken]) {
        await revokeGitLabToken(application, token, { redact: (text) => secrets.redact(text) });
      }
      await tx
        .deleteFrom('source_control_secrets')
        .where('connection_id', '=', connectionId)
        .where('name', 'in', [ACCESS_TOKEN, REFRESH_TOKEN, OAUTH_GRANT])
        .execute();
      return true;
    });
    this.cachedTokens.delete(connectionId);
    if (revoked) this.logger.info('gitlab grant revoked', { connectionId });
  }

  /**
   * Builds the provider of a GitLab connection by id, removed or not: the
   * revocation of a removed connection's sandbox tokens still needs it.
   *
   * @param connectionId - The connection.
   * @returns Its provider, or null when no GitLab connection has that id.
   */
  async providerById(connectionId: string): Promise<GitLabGitHostProvider | null> {
    const row = await this.db
      .selectFrom('source_control_connections')
      .selectAll()
      .where('id', '=', connectionId)
      .where('provider', '=', 'gitlab')
      .executeTakeFirst();
    return row === undefined ? null : this.providerOf(recordOfRow(row));
  }

  // --- Registration and authorization ---------------------------------------------------

  /**
   * Registers a GitLab OAuth application: a connection that waits for its
   * authorization.
   *
   * @param user - The admin.
   * @param input - The parsed request.
   * @returns The connection, `action_required` with `authorization_required`.
   * @throws GitLabRouteError `encryption_key_missing`, `limit_reached`,
   *   `already_connected`.
   */
  async register(
    user: Me,
    input: z.output<typeof RegisterGitLabRequestSchema>,
  ): Promise<SourceControlConnection> {
    registerSecretForRedaction(input.secret);
    if (!this.store.available) throw keyMissing();
    const id = randomUUID();
    const decision = gitLabPushConfinement({
      baseUrl: input.baseUrl,
      pushThroughExternalBots: input.pushThroughExternalBots,
      isAdmin: null,
      scopes: [],
    });
    const { capabilities, limitations } = gitLabCapabilities(decision);
    const details: GitLabStoredDetails = {
      applicationId: input.applicationId,
      scopes: [],
      user: null,
      authorizedAt: null,
      version: null,
      pushThroughExternalBots: input.pushThroughExternalBots,
      pushConfinement: decision.confinement,
    };
    const host = repositoryHostOf(input.baseUrl);
    const environmentHost =
      this.config.gitHost.provider === 'github'
        ? this.config.gitHost.github.host.toLowerCase()
        : null;
    try {
      const row = await this.db.transaction().execute(async (tx) => {
        await lockSourceControlConnections(tx);
        if ((await countActiveConnections(tx)) >= MAX_SOURCE_CONTROL_CONNECTIONS) {
          throw new GitLabRouteError(
            'limit_reached',
            `At most ${MAX_SOURCE_CONTROL_CONNECTIONS} source control connections`,
          );
        }
        const active = await tx
          .selectFrom('source_control_connections')
          .select(['provider', 'base_url'])
          .where('removed_at', 'is', null)
          .execute();
        const taken =
          host === environmentHost ||
          active.some((other) =>
            other.provider === 'gitlab'
              ? other.base_url === input.baseUrl
              : repositoryHostOf(other.base_url) === host,
          );
        if (taken) {
          throw new GitLabRouteError(
            'already_connected',
            'A connection already serves this base URL',
          );
        }
        const inserted = await tx
          .insertInto('source_control_connections')
          .values({
            id,
            provider: 'gitlab',
            vcs: 'git',
            base_url: input.baseUrl,
            display_name: input.displayName ?? host,
            status: 'action_required',
            status_reason: 'authorization_required',
            status_message: null,
            details: JSON.stringify(details),
            capabilities: JSON.stringify(capabilities),
            limitations: JSON.stringify(limitations),
            reach: null,
            created_by: user.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.store.put(tx, id, APPLICATION_SECRET, input.secret);
        return inserted;
      });
      this.logger.info('gitlab application registered', {
        connectionId: id,
        baseUrl: input.baseUrl,
      });
      return toSourceControlConnection(recordOfRow(row));
    } catch (error) {
      if (error instanceof EncryptionKeyMissingError) throw keyMissing();
      if (isUniqueViolation(error)) {
        throw new GitLabRouteError(
          'already_connected',
          'A connection already serves this base URL',
        );
      }
      throw error;
    }
  }

  /**
   * Starts the authorization of a GitLab connection: stores a state with a
   * sealed PKCE verifier and builds GitLab's authorization URL.
   *
   * @param user - The admin.
   * @param connectionId - The connection.
   * @param publicOrigin - The server's public origin (the redirect URI's).
   * @returns Where to send the browser.
   * @throws GitLabRouteError `not_found`, `wrong_provider`,
   *   `encryption_key_missing`, `limit_reached`.
   */
  async startAuthorization(
    user: Me,
    connectionId: string,
    publicOrigin: string,
  ): Promise<GitLabAuthorizationStart> {
    const record = await this.activeRecord(connectionId);
    if (!this.store.available) throw keyMissing();
    const details = detailsOf(record);
    const { verifier, challenge } = createPkcePair();
    try {
      const started = await this.db.transaction().execute((tx) =>
        createSourceControlState(tx, this.config.environmentKeys, {
          userId: user.id,
          provider: 'gitlab',
          connectionId,
          baseUrl: record.baseUrl,
          organization: null,
          ttlMs: GITLAB_AUTHORIZATION_STATE_TTL_MS,
          verifier,
        }),
      );
      return {
        authorizeUrl: gitLabAuthorizeUrl({
          baseUrl: record.baseUrl,
          applicationId: details.applicationId,
          redirectUri: gitLabRedirectUri(publicOrigin),
          state: started.state,
          codeChallenge: challenge,
          pushThroughExternalBots: details.pushThroughExternalBots,
        }),
        state: started.state,
        expiresAt: started.expiresAt.toISOString(),
      };
    } catch (error) {
      if (error instanceof SourceControlStateLimitError) {
        throw new GitLabRouteError('limit_reached', error.message);
      }
      if (error instanceof EncryptionKeyMissingError) throw keyMissing();
      throw error;
    }
  }

  /**
   * Completes an authorization: consumes the state, exchanges the code,
   * stores the tokens, and runs the connection's first check.
   *
   * @remarks
   * The state is consumed in its own transaction, committed before GitLab is
   * asked anything: a reload or a replay reads `state_used`, and a code is
   * never exchanged twice. The code is then exchanged and the tokens stored
   * in one transaction that holds the connection's row, so a removal
   * meanwhile never leaves a grant the server holds no copy of.
   *
   * @param input - The logged-in account (null without a login), GitLab's
   *   query, and the server's public origin.
   * @returns The query of the settings page to redirect to.
   */
  async completeAuthorization(input: {
    userId: string | null;
    query: GitLabCallbackQuery;
    publicOrigin: string;
  }): Promise<SourceControlRedirectQuery> {
    let outcome;
    try {
      outcome = await this.db.transaction().execute((tx) =>
        consumeSourceControlState(tx, this.config.environmentKeys, {
          state: input.query.state,
          provider: 'gitlab',
          userId: input.userId,
        }),
      );
    } catch (error) {
      if (error instanceof SealedValueError) return { error: 'encryption_key_missing' };
      throw error;
    }
    if (outcome.kind === 'state_invalid') return { error: 'state_invalid' };
    if (outcome.kind !== 'ok') return { connection: outcome.connectionId, error: outcome.kind };
    const connectionId = outcome.state.connectionId;
    const fail = (error: SourceControlCallbackErrorCode): SourceControlRedirectQuery => ({
      connection: connectionId,
      error,
    });
    if (input.query.error !== undefined) return fail('denied');
    const code = input.query.code;
    if (code === undefined || code === '' || outcome.state.verifier === null) {
      return fail('token_exchange_failed');
    }
    if (!this.store.available) return fail('encryption_key_missing');
    const redirectUri = gitLabRedirectUri(input.publicOrigin);
    const verifier = outcome.state.verifier;
    // The code is exchanged while this transaction holds the connection's
    // row: a removal either committed first (no code is exchanged, no grant
    // exists), or waits until the grant is stored, and its cleanup then
    // revokes it. A grant never exists without a copy the server can revoke.
    type Exchange =
      { kind: 'stored' } | { kind: 'removed' } | { kind: 'refused'; error: GitLabOAuthError };
    let exchange: Exchange;
    try {
      exchange = await this.db.transaction().execute(async (tx): Promise<Exchange> => {
        const locked = await tx
          .selectFrom('source_control_connections')
          .selectAll()
          .where('id', '=', connectionId)
          .where('provider', '=', 'gitlab')
          .where('removed_at', 'is', null)
          .forUpdate()
          .executeTakeFirst();
        if (locked === undefined) return { kind: 'removed' };
        const record = recordOfRow(locked);
        const application = await this.application(tx, record, redirectUri);
        let grant: GitLabTokenGrant;
        try {
          grant = await exchangeGitLabCode(
            application,
            { code, verifier },
            { redact: (text) => secrets.redact(text) },
          );
        } catch (error) {
          if (!(error instanceof GitLabOAuthError)) throw error;
          return { kind: 'refused', error };
        }
        secrets.addExpiring(grant.accessToken, grant.expiresAt);
        secrets.addExpiring(grant.refreshToken, grant.expiresAt);
        await this.writeGrant(tx, connectionId, grant, redirectUri);
        const details: GitLabStoredDetails = {
          ...detailsOf(record),
          scopes: grant.scopes,
          user: null,
          authorizedAt: new Date().toISOString(),
        };
        await tx
          .updateTable('source_control_connections')
          .set({
            details: JSON.stringify(details),
            authorization_revision: randomUUID(),
            updated_at: sql<Date>`now()`,
          })
          .where('id', '=', connectionId)
          .execute();
        return { kind: 'stored' };
      });
    } catch (error) {
      if (error instanceof SealedValueError || error instanceof EncryptionKeyMissingError) {
        return fail('encryption_key_missing');
      }
      throw error;
    }
    if (exchange.kind === 'removed') return { error: 'state_invalid' };
    if (exchange.kind === 'refused') {
      this.logger.warn('gitlab refused the authorization code', {
        connectionId,
        code: exchange.error.code,
        reason: exchange.error.message,
      });
      return fail(
        exchange.error.code === 'host_unavailable' ? 'host_unavailable' : 'token_exchange_failed',
      );
    }
    this.cachedTokens.delete(connectionId);
    const checked = await this.checkConnection(connectionId);
    // Removed right after the grant was stored: its cleanup revokes the grant.
    if (checked === null) return { error: 'state_invalid' };
    if (checked.status === 'connected') {
      this.logger.info('gitlab connection authorized', { connectionId });
      return { connection: connectionId, outcome: 'authorized' };
    }
    return fail(checked.statusReason === 'host_unavailable' ? 'host_unavailable' : 'internal');
  }

  // --- Tokens ----------------------------------------------------------------------------

  /**
   * The access tokens of a connection, as its provider uses them.
   *
   * @param connectionId - The connection.
   * @returns The token source.
   */
  tokenSource(connectionId: string): GitLabTokenSource {
    return {
      accessToken: async (signal) => {
        const cached = this.cachedTokens.get(connectionId);
        if (
          cached !== undefined &&
          cached.expiresAt - Date.now() > GITLAB_TOKEN_REFRESH_MARGIN_MS
        ) {
          return cached.accessToken;
        }
        return this.currentAccessToken(connectionId, null, signal);
      },
      renew: (rejected, signal) => {
        this.cachedTokens.delete(connectionId);
        return this.currentAccessToken(connectionId, rejected, signal);
      },
    };
  }

  private boundTokenSource(record: SourceControlConnectionRecord): GitLabTokenSource {
    const read = async (rejected: string | null, signal?: AbortSignal): Promise<string> => {
      const current = async (): Promise<boolean> => {
        const row = await this.db
          .selectFrom('source_control_connections')
          .select('authorization_revision')
          .where('id', '=', record.id)
          .where('removed_at', 'is', null)
          .executeTakeFirst();
        return (
          row !== undefined && row.authorization_revision === (record.authorizationRevision ?? null)
        );
      };
      const unavailable = () =>
        new GitHostError('not_configured', 'The GitLab connection authorization changed');
      if (!(await current())) throw unavailable();
      const token = await this.currentAccessToken(record.id, rejected, signal);
      // The token could have been read just as an authorization was replaced.
      if (!(await current())) throw unavailable();
      return token;
    };
    return { accessToken: (signal) => read(null, signal), renew: read };
  }

  /**
   * Returns an access token with more than the margin left that is not the
   * rejected one, refreshing the grant under the row lock when needed.
   *
   * @param connectionId - The connection.
   * @param rejected - The token GitLab just refused (401), or null.
   * @param signal - Aborts the refresh.
   * @returns The access token.
   * @throws GitHostError `unauthorized` when the connection has no grant or
   *   GitLab refused the refresh (the status is stored first); `server`
   *   when GitLab failed.
   */
  private async currentAccessToken(
    connectionId: string,
    rejected: string | null,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const usable = (grant: StoredGrant): boolean =>
      grant.accessToken !== rejected &&
      grant.expiresAt - Date.now() > GITLAB_TOKEN_REFRESH_MARGIN_MS;
    const current = await this.readGrant(this.db, connectionId);
    if (current === null) {
      throw new GitHostError('unauthorized', 'The GitLab connection is not authorized');
    }
    if (usable(current)) return this.remember(connectionId, current);

    type Outcome = { kind: 'failed'; error: GitHostError } | { kind: 'ok'; grant: StoredGrant };
    const result = await this.db.transaction().execute(async (tx): Promise<Outcome> => {
      const row = await tx
        .selectFrom('source_control_connections')
        .selectAll()
        .where('id', '=', connectionId)
        .where('provider', '=', 'gitlab')
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) {
        return {
          kind: 'failed',
          error: new GitHostError('unauthorized', 'The GitLab connection is gone'),
        };
      }
      const locked = await this.readGrant(tx, connectionId);
      if (locked === null) {
        return {
          kind: 'failed',
          error: new GitHostError('unauthorized', 'The GitLab connection is not authorized'),
        };
      }
      // Another caller (or server) refreshed while this one waited for the lock.
      if (usable(locked)) return { kind: 'ok', grant: locked };
      const application = await this.application(tx, recordOfRow(row), locked.redirectUri);
      let grant: GitLabTokenGrant;
      try {
        grant = await refreshGitLabToken(application, locked.refreshToken, {
          signal,
          redact: (text) => secrets.redact(text),
        });
      } catch (error) {
        if (!(error instanceof GitLabOAuthError)) throw error;
        if (error.code === 'invalid_grant' || error.code === 'invalid_client') {
          const reason =
            error.code === 'invalid_grant' ? 'authorization_revoked' : 'credentials_rejected';
          await setStatus(tx, connectionId, 'error', reason, error.message);
          this.logger.warn('gitlab refused the refresh token', { connectionId, reason });
          return {
            kind: 'failed',
            error: new GitHostError('unauthorized', `GitLab refused the grant: ${reason}`),
          };
        }
        throw new GitHostError('server', error.message, { status: error.status });
      }
      secrets.addExpiring(grant.accessToken, grant.expiresAt);
      secrets.addExpiring(grant.refreshToken, grant.expiresAt);
      await this.writeGrant(tx, connectionId, grant, locked.redirectUri);
      return {
        kind: 'ok',
        grant: {
          accessToken: grant.accessToken,
          refreshToken: grant.refreshToken,
          expiresAt: grant.expiresAt.getTime(),
          redirectUri: locked.redirectUri,
        },
      };
    });
    if (result.kind === 'failed') {
      this.cachedTokens.delete(connectionId);
      throw result.error;
    }
    return this.remember(connectionId, result.grant);
  }

  private remember(connectionId: string, grant: StoredGrant): string {
    this.cachedTokens.set(connectionId, {
      accessToken: grant.accessToken,
      expiresAt: grant.expiresAt,
    });
    return grant.accessToken;
  }

  /**
   * Opens a connection's grant.
   *
   * @param db - Connection or transaction.
   * @param connectionId - The connection.
   * @returns The grant, or null before the first authorization.
   * @throws SealedValueError when the server cannot open it.
   */
  private async readGrant(db: DbOrTx, connectionId: string): Promise<StoredGrant | null> {
    const rows = await db
      .selectFrom('source_control_secrets')
      .select(['name', 'sealed', 'key_id'])
      .where('connection_id', '=', connectionId)
      .where('name', 'in', [ACCESS_TOKEN, REFRESH_TOKEN, OAUTH_GRANT])
      .execute();
    const open = (name: string): string | null => {
      const row = rows.find((candidate) => candidate.name === name);
      return row === undefined
        ? null
        : openConnectionSecret(this.config.environmentKeys, connectionId, name, {
            sealed: row.sealed,
            keyId: row.key_id,
          });
    };
    const accessToken = open(ACCESS_TOKEN);
    const refreshToken = open(REFRESH_TOKEN);
    const meta = open(OAUTH_GRANT);
    if (accessToken === null || refreshToken === null || meta === null) return null;
    const parsed = JSON.parse(meta) as { expiresAt?: unknown; redirectUri?: unknown };
    const expiresAt = typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0;
    const redirectUri = typeof parsed.redirectUri === 'string' ? parsed.redirectUri : '';
    const until = new Date(Math.max(expiresAt, Date.now()));
    secrets.addExpiring(accessToken, until);
    secrets.addExpiring(refreshToken, until);
    return { accessToken, refreshToken, expiresAt, redirectUri };
  }

  /**
   * Stores a grant, sealed, in the caller's transaction.
   *
   * @remarks
   * The tokens are registered with the redactor as expiring values (a grant
   * is replaced every two hours), not for the life of the process.
   *
   * @param tx - Open transaction, holding the connection's row lock.
   * @param connectionId - The connection.
   * @param grant - The tokens.
   * @param redirectUri - The redirect URI the grant was made with.
   * @throws EncryptionKeyMissingError without `ORCH_ENVIRONMENT_KEY`.
   */
  private async writeGrant(
    tx: Tx,
    connectionId: string,
    grant: GitLabTokenGrant,
    redirectUri: string,
  ): Promise<void> {
    const key = this.config.environmentKeys.current;
    if (key === null) throw new EncryptionKeyMissingError();
    const values: [string, string][] = [
      [ACCESS_TOKEN, grant.accessToken],
      [REFRESH_TOKEN, grant.refreshToken],
      [OAUTH_GRANT, JSON.stringify({ expiresAt: grant.expiresAt.getTime(), redirectUri })],
    ];
    for (const [name, value] of values) {
      const sealed = sealConnectionSecret(key, connectionId, name, value);
      await tx
        .insertInto('source_control_secrets')
        .values({ connection_id: connectionId, name, sealed: sealed.sealed, key_id: sealed.keyId })
        .onConflict((conflict) =>
          conflict.columns(['connection_id', 'name']).doUpdateSet({
            sealed: sealed.sealed,
            key_id: sealed.keyId,
            updated_at: sql<Date>`now()`,
          }),
        )
        .execute();
    }
  }

  /**
   * Builds the application of a connection, as the token endpoint needs it.
   *
   * @param db - Connection or transaction.
   * @param record - The connection.
   * @param redirectUri - The redirect URI of the grant.
   * @returns The application, its secret opened.
   * @throws SealedValueError when the server cannot open the secret.
   * @throws GitHostError `unauthorized` when the connection has no secret.
   */
  private async application(
    db: DbOrTx,
    record: SourceControlConnectionRecord,
    redirectUri: string,
  ): Promise<GitLabOAuthApplication> {
    const secret = await this.store.get(db, record.id, APPLICATION_SECRET);
    if (secret === null) {
      throw new GitHostError('unauthorized', 'The GitLab connection has no application secret');
    }
    return {
      baseUrl: record.baseUrl,
      applicationId: detailsOf(record).applicationId,
      secret,
      redirectUri,
    };
  }

  // --- Checks ----------------------------------------------------------------------------

  /**
   * Checks a connection and stores what it learned.
   *
   * @param connectionId - The connection.
   * @param signal - Aborts GitLab's calls.
   * @returns The connection after the check, or null when it is not a
   *   GitLab connection in use.
   */
  private async checkConnection(
    connectionId: string,
    signal?: AbortSignal,
  ): Promise<SourceControlConnectionRecord | null> {
    const row = await this.db
      .selectFrom('source_control_connections')
      .selectAll()
      .where('id', '=', connectionId)
      .where('provider', '=', 'gitlab')
      .where('removed_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) return null;
    const record = recordOfRow(row);
    const details = detailsOf(record);
    let grant: StoredGrant | null;
    try {
      grant = await this.readGrant(this.db, connectionId);
      await this.store.get(this.db, connectionId, APPLICATION_SECRET);
    } catch (error) {
      if (!(error instanceof SealedValueError)) throw error;
      return this.storeCheck(record, { status: 'error', ...unreadableSecretStatus(error) });
    }
    if (grant === null) {
      return this.storeCheck(record, {
        status: 'action_required',
        reason: 'authorization_required',
        message: null,
      });
    }
    const gitlab = this.providerOf(record, true);
    let user: Awaited<ReturnType<GitLabGitHostProvider['currentUser']>>;
    try {
      user = await gitlab.currentUser(signal);
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      if (error.kind === 'unauthorized') {
        // A refused refresh already stored its reason; keep it.
        const after = await this.db
          .selectFrom('source_control_connections')
          .select(['status', 'status_reason'])
          .where('id', '=', connectionId)
          .executeTakeFirst();
        const reason =
          after?.status === 'error' && after.status_reason !== null
            ? after.status_reason
            : 'authorization_revoked';
        return this.storeCheck(record, { status: 'error', reason, message: error.message });
      }
      return this.storeCheck(record, {
        status: 'error',
        reason: 'host_unavailable',
        message: error.message,
      });
    }
    let version = details.version;
    try {
      version = (await gitlab.instanceVersion(signal)).slice(0, 50);
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      this.logger.warn('gitlab version unknown', { connectionId, reason: error.message });
    }
    const decision = gitLabPushConfinement({
      baseUrl: record.baseUrl,
      pushThroughExternalBots: details.pushThroughExternalBots,
      isAdmin: user.is_admin === true,
      scopes: details.scopes,
    });
    const next: GitLabStoredDetails = {
      ...details,
      user: {
        id: String(user.id),
        username: user.username.slice(0, 255),
        name: (user.name ?? '').slice(0, 255),
        webUrl: httpsOrNull(user.web_url),
      },
      version,
      pushConfinement: decision.confinement,
    };
    return this.storeCheck(record, {
      status: 'connected',
      reason: null,
      message: null,
      details: next,
      ...gitLabCapabilities(decision),
    });
  }

  /**
   * Stores the outcome of a check. `updated_at` changes only when what the
   * connection declares changes (status, details, capabilities), so the
   * registry rebuilds its client only then.
   *
   * @param record - The connection before the check.
   * @param outcome - Status, reason and message, and what changed.
   * @returns The connection after the check.
   */
  private async storeCheck(
    record: SourceControlConnectionRecord,
    outcome: {
      status: SourceControlConnectionStatus;
      reason: string | null;
      message: string | null;
      details?: GitLabStoredDetails;
      capabilities?: string[];
      limitations?: SourceControlLimitation[];
    },
  ): Promise<SourceControlConnectionRecord | null> {
    const details = outcome.details ?? detailsOf(record);
    const capabilities = outcome.capabilities ?? record.capabilities;
    const limitations = outcome.limitations ?? record.limitations;
    const changed =
      outcome.status !== record.status ||
      outcome.reason !== record.statusReason ||
      JSON.stringify(details) !== JSON.stringify(detailsOf(record)) ||
      JSON.stringify(capabilities) !== JSON.stringify(record.capabilities) ||
      JSON.stringify(limitations) !== JSON.stringify(record.limitations);
    const message =
      outcome.message === null
        ? null
        : secrets.redact(outcome.message).slice(0, MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH);
    const row = await this.db
      .updateTable('source_control_connections')
      .set({
        status: outcome.status,
        status_reason: outcome.reason,
        status_message: message,
        details: JSON.stringify(details),
        capabilities: JSON.stringify(capabilities),
        limitations: JSON.stringify(limitations),
        checked_at: sql<Date>`now()`,
        ...(changed ? { updated_at: sql<Date>`now()` } : {}),
      })
      .where('id', '=', record.id)
      .where('removed_at', 'is', null)
      .where(
        'authorization_revision',
        record.authorizationRevision == null ? 'is' : '=',
        record.authorizationRevision ?? null,
      )
      .returningAll()
      .executeTakeFirst();
    return row === undefined ? null : recordOfRow(row);
  }

  // --- Helpers ---------------------------------------------------------------------------

  private providerOf(record: SourceControlConnectionRecord, bound = false): GitLabGitHostProvider {
    const details = detailsOf(record);
    return new GitLabGitHostProvider({
      baseUrl: record.baseUrl,
      tokens: bound ? this.boundTokenSource(record) : this.tokenSource(record.id),
      version: details.version,
      pushConfinement: details.pushConfinement,
      userAgent: `${APP_SLUG}-server`,
      logger: this.logger,
      redact: (text) => secrets.redact(text),
      registerSecret: (token, expiresAt) => {
        secrets.addExpiring(token, expiresAt);
      },
      onExternalNotConfirmed: () => {
        this.check(record.id).catch((error: unknown) => {
          this.logger.error('gitlab connection check failed', {
            connectionId: record.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
    });
  }

  private async activeRecord(connectionId: string): Promise<SourceControlConnectionRecord> {
    const row = await this.db
      .selectFrom('source_control_connections')
      .selectAll()
      .where('id', '=', connectionId)
      .where('removed_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) throw new GitLabRouteError('not_found', 'No such connection');
    if (row.provider !== 'gitlab') {
      throw new GitLabRouteError('wrong_provider', 'This route is for GitLab connections');
    }
    return recordOfRow(row);
  }
}

/**
 * Reads the stored details of a GitLab connection.
 *
 * @param record - The connection.
 * @returns Its details; defaults for fields a damaged row lacks.
 */
export function detailsOf(record: SourceControlConnectionRecord): GitLabStoredDetails {
  const parsed = StoredDetailsSchema.safeParse(record.details);
  if (parsed.success) return parsed.data;
  const raw = record.details;
  return {
    applicationId: typeof raw.applicationId === 'string' ? raw.applicationId : 'unknown',
    scopes: [],
    user: null,
    authorizedAt: null,
    version: null,
    pushThroughExternalBots: raw.pushThroughExternalBots === true,
    pushConfinement: null,
  };
}

/**
 * Stores a status and its reason.
 *
 * @param db - Connection or transaction.
 * @param connectionId - The connection.
 * @param status - The status.
 * @param reason - Its reason.
 * @param message - GitLab's words, redacted here.
 */
async function setStatus(
  db: DbOrTx,
  connectionId: string,
  status: SourceControlConnectionStatus,
  reason: string,
  message: string,
): Promise<void> {
  await db
    .updateTable('source_control_connections')
    .set({
      status,
      status_reason: reason,
      status_message: secrets.redact(message).slice(0, MAX_SOURCE_CONTROL_STATUS_MESSAGE_LENGTH),
      updated_at: sql<Date>`now()`,
    })
    .where('id', '=', connectionId)
    .execute();
}

/**
 * The error of a route that must store a secret without a key.
 *
 * @returns The error.
 */
function keyMissing(): GitLabRouteError {
  return new GitLabRouteError(
    'encryption_key_missing',
    'Set ORCH_ENVIRONMENT_KEY: the server cannot store GitLab secrets without it',
  );
}

/**
 * Tells whether Postgres refused a row for a unique index.
 *
 * @param error - What the query threw.
 * @returns True for SQLSTATE 23505.
 */
function isUniqueViolation(error: unknown): boolean {
  return (
    error !== null && typeof error === 'object' && (error as { code?: unknown }).code === '23505'
  );
}

/**
 * Keeps an `https` URL, drops anything else.
 *
 * @param value - A URL from GitLab, or nothing.
 * @returns The URL, or null.
 */
function httpsOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && value.length <= 2000 ? value : null;
}
