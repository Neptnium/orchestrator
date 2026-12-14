import { exactGrantPattern } from '@app/protocol';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sandboxTokenRevocationState } from '@app/protocol';
import { sql } from 'kysely';
import { insertAuditEvent, SYSTEM_ACTOR } from '../audit/audit-record.js';
import { hashToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  GitHostError,
  type ProviderToken,
  type ProviderTokenRef,
  type RepositoryCredential,
  UnsettledTokenError,
} from '../git-host/git-host-provider.js';
import { revokeGitHubInstallationToken } from '../github/github-installation-revocation.js';
import { JobsService } from '../jobs/jobs.service.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import type {
  SandboxTokenRevocations,
  SandboxTokenRevocationScope,
} from './sandbox-token-revocations.js';
import { openConnectionSecret, sealConnectionSecret } from './source-control-secrets.js';
import { GitLabConnections } from '../gitlab/gitlab-connections.service.js';
import type { GitLabGitHostProvider } from '../gitlab/gitlab-git-host-provider.js';

const GITHUB_TOKEN_KIND = 'github_installation_token';

/** Most revocations run at once on one server. */
const REVOCATION_CONCURRENCY = 4;

/**
 * Most transactions of sandbox token work (issuances and revocations, which
 * hold a session's lock while the provider answers) that hold a pooled connection
 * at once on one server.
 *
 * @remarks
 * The work inside such a transaction needs connections of its own: reading
 * the connection's OAuth grant, refreshing it. Without a bound, as many
 * requests as the pool has connections (10) would each hold one and wait for
 * another, forever, and every other database request would stall with them.
 * With at most this many holders, their own reads always find a connection.
 */
export const SANDBOX_TOKEN_LOCK_HOLDERS = 3;

/**
 * A counting semaphore: at most a number of holders at once, the others
 * waiting in order without holding anything.
 */
class Slots {
  private used = 0;
  private readonly waiting: (() => void)[] = [];

  /**
   * Creates the semaphore.
   *
   * @param size - How many may hold a slot at once.
   */
  constructor(private readonly size: number) {}

  /**
   * Runs work in a slot, waiting for one first.
   *
   * @param work - The work.
   * @param signal - Gives up the wait (not the work) when it aborts.
   * @returns What the work returns.
   * @throws GitHostError `timeout` when the signal aborts before a slot frees up.
   */
  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await work();
    } finally {
      this.release();
    }
  }

  private acquire(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted === true) {
      return Promise.reject(new GitHostError('timeout', 'No slot for sandbox token work in time'));
    }
    if (this.used < this.size) {
      this.used += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener('abort', abandon);
        resolve();
      };
      const abandon = (): void => {
        const index = this.waiting.indexOf(grant);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new GitHostError('timeout', 'No slot for sandbox token work in time'));
      };
      signal?.addEventListener('abort', abandon, { once: true });
      this.waiting.push(grant);
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    // The slot passes straight to the next waiter: `used` stays the same.
    if (next === undefined) this.used -= 1;
    else next();
  }
}

/** The kinds of provider tokens GitLab revokes by id. */
const TOKEN_KINDS: readonly string[] = ['deploy_token', 'project_access_token'];

/** Postgres's error code for a lock wait that reached `lock_timeout`. */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Takes the lock of a session's sandbox tokens: one issuance, rotation or
 * revocation of that session at a time.
 *
 * @param tx - Open transaction; the lock is released with it.
 * @param sessionId - The session.
 * @param deadline - Stop waiting at this time (milliseconds since the
 *   epoch); absent: wait as long as it takes.
 * @throws GitHostError `timeout` when the deadline passes first.
 */
async function lockSessionTokens(tx: Tx, sessionId: string, deadline?: number): Promise<void> {
  const key = `orch.sandbox_tokens.${sessionId}`;
  if (deadline === undefined) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
    return;
  }
  const left = Math.floor(deadline - Date.now());
  if (left <= 0) throw new GitHostError('timeout', "No time left to take the session's token lock");
  try {
    // For this wait only: set back to "no limit" once the lock is held.
    await sql`select set_config('lock_timeout', ${`${String(left)}ms`}, true)`.execute(tx);
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === LOCK_NOT_AVAILABLE) {
      throw new GitHostError('timeout', "The session's token lock was not free in time");
    }
    throw error;
  }
  await sql`select set_config('lock_timeout', '0', true)`.execute(tx);
}

/** Thrown by a revocation attempt that is not settled yet: the job retries. */
class RevocationPendingError extends Error {
  /**
   * Builds the error.
   *
   * @param detail - What the provider answered.
   */
  constructor(detail: string) {
    super(`sandbox token revocation not settled yet: ${detail}`);
    this.name = 'RevocationPendingError';
  }
}

/**
 * Revokes the sandbox tokens of GitLab connections (docs/protocol.md,
 * "Repository credentials on GitLab", "Issuing and revoking").
 *
 * @remarks
 * - Each token gets a `sandbox_token.revoke` job at its announced expiry,
 *   enqueued in the transaction that records its issuance.
 * - A job is retried (30 s doubling to 15 minutes) until the revocation is
 *   settled (`sandboxTokenRevocationState`): GitLab confirmed it, a 404 was
 *   confirmed by a lookup, or the token's own GitLab expiry passed. An
 *   ambiguous 404 stays pending, so a removed connection keeps its grant.
 * - A session that ends (the `session.changed` signal, then Postgres says it
 *   is terminal) gets every outstanding token revoked at once. A lost signal
 *   only delays that until each token's scheduled revocation.
 * - The issuances, rotations and revocations of one session take the same
 *   advisory lock: GitLab revokes a whole token family when a token that
 *   was already rotated is rotated again.
 *
 * Postgres holds everything: the token's id, kind, project and GitLab expiry
 * on its `git_credential_issuances` row. GitHub bearers are sealed separately
 * until revocation or expiry.
 */
@Injectable()
export class SandboxTokenRevocationService implements SandboxTokenRevocations {
  private readonly logger: JsonLogger;
  private readonly slots = new Slots(SANDBOX_TOKEN_LOCK_HOLDERS);

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(GitLabConnections) private readonly gitlab: GitLabConnections,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sandbox-tokens');
  }

  /** Starts the worker for durable revocation intents. */
  async start(): Promise<void> {
    await this.jobs.work(
      'sandbox_token.revoke',
      async (data, job) =>
        this.revoke(data.issuanceId, await this.jobs.attemptSignal(this.db, job)),
      REVOCATION_CONCURRENCY,
    );
  }

  /**
   * Runs a push issuance of a session alone, with its token to rotate, and
   * records what it issued before the session's lock is released.
   *
   * @remarks
   * Under the session's lock, in one transaction: the token to rotate is
   * read, the provider is asked, and the new token is recorded on the
   * issuance row (its id, kind, project and expiry, never its value) with its
   * revocation scheduled at its announced expiry; the rotated token's own row
   * is settled. The next issuance of the session therefore rotates this one,
   * never the token it replaced (rotating that again would make GitLab revoke
   * the whole family). A token the provider issued but could not revoke
   * ({@link UnsettledTokenError}) is recorded on a row of its own and revoked
   * at once. The issuance first waits for one of
   * {@link SANDBOX_TOKEN_LOCK_HOLDERS} slots, before its transaction takes a
   * pooled connection.
   *
   * The deadline bounds both waits: for a slot, and for the session's lock
   * (Postgres's `lock_timeout`, set to the time left), which a revocation of
   * the same session may hold while GitLab answers slowly.
   *
   * @param input - The session, the connection, the issuance row, and the
   *   deadline (milliseconds since the epoch) after which it stops waiting.
   * @param issue - The issuance, given the token to rotate.
   * @returns What `issue` returns.
   * @throws GitHostError `timeout` when the deadline passes before it holds a
   *   slot and the session's lock; whatever `issue` throws.
   */
  async issueExclusive<T extends { credential: RepositoryCredential }>(
    input: {
      sessionId: string;
      connectionId: string;
      issuanceId: string;
      deadline?: number;
      providerProjectId?: string;
      operation?: 'fetch' | 'push';
    },
    issue: (rotate: ProviderTokenRef | null) => Promise<T>,
  ): Promise<T> {
    type Outcome = { kind: 'issued'; value: T } | { kind: 'failed'; error: unknown };
    const { deadline } = input;
    const outcome = await this.slots.run(
      () =>
        this.db.transaction().execute(async (tx): Promise<Outcome> => {
          await lockSessionTokens(tx, input.sessionId, deadline);
          const previous = await this.rotatable(tx, input);
          let value: T;
          try {
            value = await issue(previous?.token ?? null);
          } catch (error) {
            // Kept, not rolled back: the token exists on the provider.
            if (error instanceof UnsettledTokenError) {
              await this.recordUnsettled(
                tx,
                input.issuanceId,
                input.connectionId,
                error.providerToken,
              );
            }
            return { kind: 'failed', error };
          }
          await this.recordToken(tx, input.issuanceId, value.credential, input.connectionId);
          if (value.credential.rotated === true && previous !== null) {
            // GitLab revoked the rotated token when it answered.
            await this.settle(tx, previous.issuanceId, 'rotated');
          }
          return { kind: 'issued', value };
        }),
      deadline === undefined ? undefined : AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    );
    if (outcome.kind === 'failed') throw outcome.error;
    return outcome.value;
  }

  /**
   * Runs work under a session's token lock, in one transaction, after a slot.
   *
   * @param input - The session and the deadline for the waits.
   * @param run - The work.
   * @returns What `run` returns.
   * @throws GitHostError `timeout` when the deadline passes before it holds
   *   a slot and the lock.
   */
  withSessionLock<R>(
    input: { sessionId: string; deadline?: number },
    run: (tx: Tx) => Promise<R>,
  ): Promise<R> {
    const { deadline } = input;
    return this.slots.run(
      () =>
        this.db.transaction().execute(async (tx) => {
          await lockSessionTokens(tx, input.sessionId, deadline);
          return run(tx);
        }),
      deadline === undefined ? undefined : AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    );
  }

  /**
   * Records an issued credential's provider token and schedules its
   * revocation, unless {@link SandboxTokenRevocationService.issueExclusive} already
   * did.
   *
   * @param tx - The transaction that marks the issuance row issued.
   * @param input - The row and the credential.
   */
  async recordIssued(
    tx: Tx,
    input: { issuanceId: string; credential: RepositoryCredential; connectionId?: string },
  ): Promise<void> {
    const token = input.credential.providerToken;
    const github = input.credential.githubInstallationApiUrl !== undefined;
    if (token === undefined && !github) return;
    const row = await tx
      .selectFrom('git_credential_issuances')
      .select(['provider_token_id', 'provider_token_kind'])
      .where('id', '=', input.issuanceId)
      .executeTakeFirst();
    if (
      (token !== undefined && row?.provider_token_id === token.tokenId) ||
      (github && row?.provider_token_kind === GITHUB_TOKEN_KIND)
    )
      return;
    await this.recordToken(tx, input.issuanceId, input.credential, input.connectionId);
  }

  /**
   * Revokes at once the token of one issuance, which is not handed out (its
   * connection was removed, or its session ended, while it was issued).
   *
   * @param tx - The transaction that settles the issuance.
   * @param issuanceId - The issuance row.
   */
  async revokeIssuedNow(tx: Tx, issuanceId: string): Promise<void> {
    const row = await tx
      .updateTable('git_credential_issuances')
      .set((eb) => ({
        revocation_reason: sql<string>`coalesce(${eb.ref('revocation_reason')}, 'issuance_invalidated')`,
      }))
      .where('id', '=', issuanceId)
      .where('revocation_settled_at', 'is', null)
      .returning('provider_token_kind')
      .executeTakeFirst();
    if (row?.provider_token_kind == null) return;
    await this.revokeSoon(tx, issuanceId);
  }

  /**
   * Invalidates issuances in the lifecycle transaction and queues revocation
   * of tokens the provider already issued. A pending issuance carries the
   * same fence, so its token is enqueued when the provider answers.
   *
   * @param tx - The lifecycle change's transaction.
   * @param scope - The resource whose access ended.
   */
  async revokeOutstanding(tx: Tx, scope: SandboxTokenRevocationScope): Promise<void> {
    let update = tx
      .updateTable('git_credential_issuances')
      .where('revocation_reason', 'is', null)
      .where('revocation_settled_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb('outcome', '=', 'pending'),
          eb('provider_expires_at', 'is not', null),
          eb('token_expires_at', '>', sql<Date>`now()`),
        ]),
      );
    if ('sessionId' in scope) {
      update = update
        .set({ revocation_reason: scope.reason ?? 'session_ended' })
        .where('session_id', '=', scope.sessionId);
    } else if ('sandboxId' in scope) {
      update = update
        .set({ revocation_reason: 'sandbox_sleeping' })
        .where('sandbox_id', '=', scope.sandboxId);
    } else if ('connectionId' in scope) {
      update = update
        .set({ revocation_reason: 'connection_removed' })
        .where('connection_id', '=', scope.connectionId);
    } else {
      update = update
        .set({ revocation_reason: 'project_access_lost' })
        .where((eb) =>
          eb.not(
            projectReferenceMembership(
              eb.ref('git_credential_issuances.owner_id'),
              eb.ref('git_credential_issuances.project_id'),
            ),
          ),
        );
      if ('projectId' in scope) {
        update = update.where('project_id', '=', scope.projectId);
      } else {
        update = update.where('organization_id', '=', scope.organizationId);
        if (scope.ownerId !== undefined) update = update.where('owner_id', '=', scope.ownerId);
      }
    }
    const rows = await update.returning(['id', 'provider_token_kind']).execute();
    for (const row of rows) {
      if (row.provider_token_kind !== null) await this.revokeSoon(tx, row.id);
    }
  }

  /**
   * Enqueues the revocation of an issuance's token now, unless one already waits.
   *
   * @param db - Connection or transaction.
   * @param issuanceId - The issuance row.
   */
  private async revokeSoon(db: DbOrTx, issuanceId: string): Promise<void> {
    const key = `now:${issuanceId}`;
    if (await this.jobs.hasPending(db, 'sandbox_token.revoke', key)) return;
    await this.jobs.send('sandbox_token.revoke', { issuanceId }, { db, singletonKey: key });
  }

  /**
   * Records a provider token and schedules cleanup at its provider expiry
   * for GitHub or the credential's revocation deadline for GitLab.
   *
   * @param tx - Open transaction.
   * @param issuanceId - The issuance row.
   * @param credential - The credential, with its provider token.
   * @param connectionId - The connection that issued the credential, if not yet recorded.
   */
  private async recordToken(
    tx: Tx,
    issuanceId: string,
    credential: RepositoryCredential,
    connectionId?: string,
  ): Promise<void> {
    const token = credential.providerToken;
    const apiUrl = credential.githubInstallationApiUrl;
    if (apiUrl !== undefined) {
      const key = this.config.environmentKeys.current;
      if (key === null) throw new Error('GitHub revocation requires the server encryption key');
      const sealed = sealConnectionSecret(
        key,
        issuanceId,
        githubSecretName(apiUrl),
        credential.token,
      );
      await tx
        .insertInto('git_credential_revocation_secrets')
        .values({
          issuance_id: issuanceId,
          api_url: apiUrl,
          sealed: sealed.sealed,
          key_id: sealed.keyId,
        })
        .execute();
    } else if (token === undefined) return;
    const row = await tx
      .updateTable('git_credential_issuances')
      .set({
        canonical_repository: exactGrantPattern(credential.repository),
        provider_token_id: token?.tokenId ?? null,
        provider_token_kind: token?.kind ?? GITHUB_TOKEN_KIND,
        provider_project_id: token?.projectId ?? null,
        provider_expires_at: token?.expiresAt ?? credential.expiresAt,
        token_expires_at: sql<Date>`coalesce(token_expires_at, ${credential.expiresAt})`,
        token_sha256: hashToken(credential.token),
        ...(connectionId === undefined ? {} : { connection_id: connectionId }),
      })
      .where('id', '=', issuanceId)
      .returning('revocation_reason')
      .executeTakeFirstOrThrow();
    if (row.revocation_reason !== null) {
      await this.revokeSoon(tx, issuanceId);
      if (apiUrl === undefined) return;
    }
    // For GitHub, keep an expiry job even when immediate revocation was
    // requested, so a failed DELETE's backoff cannot extend secret retention.
    await this.jobs.send(
      'sandbox_token.revoke',
      { issuanceId },
      { db: tx, startAfter: credential.expiresAt },
    );
  }

  /**
   * Records, on a row of its own copied from the request's issuance, a token
   * the provider issued and could not revoke, and revokes it at once.
   *
   * @remarks
   * The request's own row then records the credential that answers it (a
   * read one), and a removal of the connection waits for this one too.
   *
   * @param tx - Open transaction.
   * @param issuanceId - The request's issuance row.
   * @param connectionId - The connection that issued this token.
   * @param token - The token left to revoke.
   */
  private async recordUnsettled(
    tx: Tx,
    issuanceId: string,
    connectionId: string,
    token: ProviderToken,
  ): Promise<void> {
    const id = randomUUID();
    await sql`
      insert into git_credential_issuances (
        id, request_id, session_id, sandbox_id, owner_id, project_id, git_host, repository,
        operation, access, fresh, outcome, error_code, completed_at, connection_id,
        provider_token_id, provider_token_kind, provider_project_id, provider_expires_at,
        organization_id, deletion_requested_at, revocation_reason
      )
      select ${id}, request_id, session_id, sandbox_id, owner_id, project_id, git_host, repository,
        operation, access, fresh, 'failed', 'forbidden', now(), ${connectionId},
        ${token.tokenId}, ${token.kind}, ${token.projectId}, ${token.expiresAt},
        organization_id, deletion_requested_at, coalesce(revocation_reason, 'issuance_invalidated')
      from git_credential_issuances where id = ${issuanceId}
    `.execute(tx);
    await this.revokeSoon(tx, id);
    this.logger.warn('provider token left unrevoked; recorded and revoking it', {
      issuanceId: id,
      tokenId: token.tokenId,
    });
  }

  /**
   * Finds the session's push token of a connection that may be rotated: the
   * newest project access token recorded (handed out or not), not settled and
   * not past its GitLab expiry. Newest by GitLab's token id, which grows with
   * each token of an instance: the order the tokens were issued in, whatever
   * the order their requests arrived in.
   *
   * @param db - Connection or transaction.
   * @param input - The session and the connection.
   * @returns The token and its issuance row, or null.
   */
  private async rotatable(
    db: DbOrTx,
    input: {
      sessionId: string;
      connectionId: string;
      providerProjectId?: string;
      operation?: 'fetch' | 'push';
    },
  ): Promise<{ issuanceId: string; token: ProviderTokenRef } | null> {
    let lookup = db
      .selectFrom('git_credential_issuances')
      .select(['id', 'provider_token_id', 'provider_project_id'])
      .where('session_id', '=', input.sessionId)
      .where('connection_id', '=', input.connectionId);
    if (input.providerProjectId !== undefined)
      lookup = lookup.where('provider_project_id', '=', input.providerProjectId);
    if (input.operation !== undefined) lookup = lookup.where('operation', '=', input.operation);
    const row = await lookup
      .where('provider_token_kind', '=', 'project_access_token')
      .where('revocation_reason', 'is', null)
      .where('revocation_settled_at', 'is', null)
      .where('provider_expires_at', '>', sql<Date>`now()`)
      .orderBy(sql`length(provider_token_id)`, 'desc')
      .orderBy('provider_token_id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (row?.provider_token_id == null || row.provider_project_id == null) return null;
    return {
      issuanceId: row.id,
      token: {
        kind: 'project_access_token',
        projectId: row.provider_project_id,
        tokenId: row.provider_token_id,
      },
    };
  }

  /**
   * Revokes one token, or confirms it can no longer be used.
   *
   * @param issuanceId - Its issuance row.
   * @param signal - The job attempt's signal.
   * @throws RevocationPendingError, or the provider's error, while it is
   *   not settled: the job retries.
   */
  private async revoke(issuanceId: string, signal: AbortSignal): Promise<void> {
    const row = await this.db
      .selectFrom('git_credential_issuances')
      .selectAll()
      .where('id', '=', issuanceId)
      .executeTakeFirst();
    if (
      row === undefined ||
      row.revocation_settled_at !== null ||
      row.provider_expires_at === null
    ) {
      return;
    }
    if (row.provider_expires_at.getTime() <= Date.now()) {
      await this.db.transaction().execute((tx) => this.settle(tx, issuanceId, 'expired'));
      return;
    }
    if (row.provider_token_kind === GITHUB_TOKEN_KIND) {
      const expiresAt = row.provider_expires_at;
      await this.revokeLocked(issuanceId, row.session_id, signal, (tx) =>
        this.revokeGitHub(tx, issuanceId, expiresAt, signal),
      );
      return;
    }
    if (
      row.provider_token_id === null ||
      row.provider_project_id === null ||
      row.provider_token_kind === null ||
      !TOKEN_KINDS.includes(row.provider_token_kind) ||
      row.connection_id === null
    )
      return;
    const provider = await this.gitlab.providerById(row.connection_id);
    if (provider === null) {
      throw new RevocationPendingError('the connection is gone; waiting for the token to expire');
    }
    const token: ProviderTokenRef = {
      kind: row.provider_token_kind as ProviderTokenRef['kind'],
      projectId: row.provider_project_id,
      tokenId: row.provider_token_id,
    };
    const providerExpiresAt = row.provider_expires_at.toISOString();
    await this.revokeLocked(issuanceId, row.session_id, signal, () =>
      this.revokeGitLab(issuanceId, providerExpiresAt, provider, token, signal),
    );
  }

  private async revokeGitHub(
    tx: Tx,
    issuanceId: string,
    expiresAt: Date,
    signal: AbortSignal,
  ): Promise<string> {
    if (expiresAt.getTime() <= Date.now()) return 'expired';
    const stored = await tx
      .selectFrom('git_credential_revocation_secrets')
      .selectAll()
      .where('issuance_id', '=', issuanceId)
      .executeTakeFirst();
    if (stored === undefined)
      throw new RevocationPendingError('GitHub revocation credential is missing');
    let token: string;
    try {
      token = openConnectionSecret(
        this.config.environmentKeys,
        issuanceId,
        githubSecretName(stored.api_url),
        {
          sealed: stored.sealed,
          keyId: stored.key_id,
        },
      );
    } catch {
      throw new RevocationPendingError('GitHub revocation credential cannot be opened');
    }
    return revokeGitHubInstallationToken(stored.api_url, token, expiresAt, signal);
  }

  /**
   * Revokes one token under its session's lock, in one transaction.
   *
   * @param issuanceId - Its issuance row.
   * @param sessionId - Its session.
   * @param signal - The job attempt's signal.
   * @param revoke - Calls the provider and returns the settlement disposition.
   * @throws RevocationPendingError, or the provider's error, while it is not settled.
   */
  private async revokeLocked(
    issuanceId: string,
    sessionId: string,
    signal: AbortSignal,
    revoke: (tx: Tx) => Promise<string>,
  ): Promise<void> {
    await this.slots.run(
      () =>
        this.db.transaction().execute(async (tx) => {
          await lockSessionTokens(tx, sessionId);
          const current = await tx
            .selectFrom('git_credential_issuances')
            .select('revocation_settled_at')
            .where('id', '=', issuanceId)
            .executeTakeFirst();
          if (current === undefined || current.revocation_settled_at !== null) return;
          signal.throwIfAborted();
          await this.settle(tx, issuanceId, await revoke(tx));
        }),
      signal,
    );
  }

  private async revokeGitLab(
    issuanceId: string,
    providerExpiresAt: string,
    provider: GitLabGitHostProvider,
    token: ProviderTokenRef,
    signal: AbortSignal,
  ): Promise<string> {
    const result = await provider.revokeRepositoryCredential(token, { signal });
    const state = sandboxTokenRevocationState({
      deleteStatus: result.deleteStatus,
      lookup: result.lookup,
      providerExpiresAt,
      now: Date.now(),
    });
    if (state === 'pending') {
      this.logger.warn('sandbox token revocation pending', {
        issuanceId,
        deleteStatus: result.deleteStatus,
        lookup: result.lookup,
      });
      throw new RevocationPendingError(
        `status ${String(result.deleteStatus)}, lookup ${String(result.lookup)}`,
      );
    }
    return result.lookup ?? `status ${String(result.deleteStatus)}`;
  }

  private async settle(tx: Tx, issuanceId: string, how: string): Promise<void> {
    const row = await tx
      .updateTable('git_credential_issuances')
      .set({ revocation_settled_at: sql<Date>`now()` })
      .where('id', '=', issuanceId)
      .where('revocation_settled_at', 'is', null)
      .returning(['session_id', 'organization_id', 'connection_id', 'revocation_reason'])
      .executeTakeFirst();
    if (row === undefined) return;
    await tx
      .deleteFrom('git_credential_revocation_secrets')
      .where('issuance_id', '=', issuanceId)
      .execute();
    await insertAuditEvent(tx, {
      action: 'git_credential.revoke',
      actor: SYSTEM_ACTOR,
      target: { kind: 'session', id: row.session_id },
      organizationId: row.organization_id,
      outcome: 'success',
      metadata: {
        issuanceId,
        connectionId: row.connection_id,
        reason: row.revocation_reason ?? (how === 'rotated' ? 'rotation' : 'expiry'),
        disposition: how,
      },
    });
    this.logger.info('sandbox token revocation settled', { issuanceId, how });
  }
}

/**
 * Binds the encrypted bearer to the namespace and API that issued it.
 *
 * @param apiUrl - The issuing GitHub API base.
 * @returns The authenticated secret name.
 */
function githubSecretName(apiUrl: string): string {
  return `${GITHUB_TOKEN_KIND}\0${apiUrl}`;
}
