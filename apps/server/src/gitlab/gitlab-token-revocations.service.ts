import { Inject, Injectable } from '@nestjs/common';
import { sandboxTokenRevocationState, TERMINAL_SESSION_STATUSES } from '@app/protocol';
import { sql } from 'kysely';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { ProviderTokenRef, RepositoryCredential } from '../git-host/git-host-provider.js';
import { JobsService } from '../jobs/jobs.service.js';
import type { SandboxTokenRevocations } from '../source-control/sandbox-token-revocations.js';
import { GitLabConnections } from './gitlab-connections.service.js';

/** Most revocations run at once on one server. */
const REVOCATION_CONCURRENCY = 4;

/** The kinds of provider tokens GitLab revokes by id. */
const TOKEN_KINDS: readonly string[] = ['deploy_token', 'project_access_token'];

/**
 * Takes the lock of a session's sandbox tokens: one issuance, rotation or
 * revocation of that session at a time.
 *
 * @param tx - Open transaction; the lock is released with it.
 * @param sessionId - The session.
 */
async function lockSessionTokens(tx: Tx, sessionId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.sandbox_tokens.${sessionId}`}, 0))`.execute(
    tx,
  );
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
 * on its `git_credential_issuances` row, never its value.
 */
@Injectable()
export class GitLabTokenRevocations implements SandboxTokenRevocations {
  private readonly logger: JsonLogger;
  private unsubscribe: (() => void) | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(GitLabConnections) private readonly gitlab: GitLabConnections,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('sandbox-tokens');
  }

  /** Starts the revocation worker and follows sessions that end. */
  async start(): Promise<void> {
    await this.jobs.work(
      'sandbox_token.revoke',
      (data, job) => this.revoke(data.issuanceId, job.signal),
      REVOCATION_CONCURRENCY,
    );
    this.unsubscribe = this.bus.subscribe('session.changed', ({ sessionId }) => {
      this.revokeOutstanding(this.db, { sessionId }).catch((error: unknown) => {
        this.logger.error('sandbox tokens of an ended session not scheduled', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
  }

  /** Stops following sessions (the worker stops with the jobs). */
  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Runs a push issuance of a session alone, with its token to rotate.
   *
   * @param input - The session and the connection.
   * @param issue - The issuance.
   * @returns What `issue` returns.
   */
  issueExclusive<T>(
    input: { sessionId: string; connectionId: string },
    issue: (rotate: ProviderTokenRef | null) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      await lockSessionTokens(tx, input.sessionId);
      return issue(await this.rotatable(tx, input));
    });
  }

  /**
   * Records a provider token and schedules its revocation.
   *
   * @param tx - The transaction that marks the issuance row issued.
   * @param input - The row, the credential, the token it was asked to
   *   rotate, and whether to revoke it at once.
   */
  async recordIssued(
    tx: Tx,
    input: {
      issuanceId: string;
      credential: RepositoryCredential;
      rotated: ProviderTokenRef | null;
      revokeNow?: boolean;
    },
  ): Promise<void> {
    const token = input.credential.providerToken;
    if (token === undefined) return;
    await tx
      .updateTable('git_credential_issuances')
      .set({
        provider_token_id: token.tokenId,
        provider_token_kind: token.kind,
        provider_project_id: token.projectId,
        provider_expires_at: token.expiresAt,
      })
      .where('id', '=', input.issuanceId)
      .execute();
    await this.jobs.send(
      'sandbox_token.revoke',
      { issuanceId: input.issuanceId },
      input.revokeNow === true ? { db: tx } : { db: tx, startAfter: input.credential.expiresAt },
    );
    if (input.credential.rotated === true && input.rotated !== null) {
      // The rotation revoked the previous token at once (GitLab answered it).
      await tx
        .updateTable('git_credential_issuances')
        .set({ revocation_settled_at: sql<Date>`now()` })
        .where('provider_token_kind', '=', input.rotated.kind)
        .where('provider_project_id', '=', input.rotated.projectId)
        .where('provider_token_id', '=', input.rotated.tokenId)
        .where('revocation_settled_at', 'is', null)
        .execute();
    }
  }

  /**
   * Revokes at once the outstanding tokens of an ended session or of a
   * connection. For a session, only once Postgres says it ended. A job
   * already waiting for a token is not doubled.
   *
   * @param db - Connection or transaction.
   * @param scope - The session or the connection.
   */
  async revokeOutstanding(
    db: DbOrTx,
    scope: { sessionId: string } | { connectionId: string },
  ): Promise<void> {
    let query = db
      .selectFrom('git_credential_issuances as issuance')
      .innerJoin('sessions', 'sessions.id', 'issuance.session_id')
      .select('issuance.id')
      .where('issuance.outcome', '=', 'issued')
      .where('issuance.provider_token_id', 'is not', null)
      .where('issuance.revocation_settled_at', 'is', null);
    query =
      'sessionId' in scope
        ? query
            .where('issuance.session_id', '=', scope.sessionId)
            .where('sessions.status', 'in', TERMINAL_SESSION_STATUSES)
        : query.where('issuance.connection_id', '=', scope.connectionId);
    const rows = await query.execute();
    for (const row of rows) {
      const key = `now:${row.id}`;
      if (await this.jobs.hasPending(db, 'sandbox_token.revoke', key)) continue;
      await this.jobs.send(
        'sandbox_token.revoke',
        { issuanceId: row.id },
        { db, singletonKey: key },
      );
    }
  }

  /**
   * Finds the session's push token of a connection that may be rotated: the
   * newest project access token not settled and not past its GitLab expiry.
   *
   * @param db - Connection or transaction.
   * @param input - The session and the connection.
   * @returns The token, or null.
   */
  private async rotatable(
    db: DbOrTx,
    input: { sessionId: string; connectionId: string },
  ): Promise<ProviderTokenRef | null> {
    const row = await db
      .selectFrom('git_credential_issuances')
      .select(['provider_token_id', 'provider_project_id'])
      .where('session_id', '=', input.sessionId)
      .where('connection_id', '=', input.connectionId)
      .where('outcome', '=', 'issued')
      .where('provider_token_kind', '=', 'project_access_token')
      .where('revocation_settled_at', 'is', null)
      .where('provider_expires_at', '>', sql<Date>`now()`)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (row?.provider_token_id == null || row.provider_project_id == null) return null;
    return {
      kind: 'project_access_token',
      projectId: row.provider_project_id,
      tokenId: row.provider_token_id,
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
      row.provider_token_id === null ||
      row.provider_project_id === null ||
      row.provider_token_kind === null ||
      !TOKEN_KINDS.includes(row.provider_token_kind) ||
      row.connection_id === null ||
      row.provider_expires_at === null
    ) {
      return;
    }
    const providerExpiresAt = row.provider_expires_at.toISOString();
    if (row.provider_expires_at.getTime() <= Date.now()) {
      await this.settle(this.db, issuanceId, 'expired');
      return;
    }
    const provider = await this.gitlab.providerById(row.connection_id);
    if (provider === null) {
      throw new RevocationPendingError('the connection is gone; waiting for the token to expire');
    }
    const token: ProviderTokenRef = {
      kind: row.provider_token_kind as ProviderTokenRef['kind'],
      projectId: row.provider_project_id,
      tokenId: row.provider_token_id,
    };
    await this.db.transaction().execute(async (tx) => {
      await lockSessionTokens(tx, row.session_id);
      const current = await tx
        .selectFrom('git_credential_issuances')
        .select('revocation_settled_at')
        .where('id', '=', issuanceId)
        .executeTakeFirst();
      if (current === undefined || current.revocation_settled_at !== null) return;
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
      await this.settle(tx, issuanceId, result.lookup ?? `status ${String(result.deleteStatus)}`);
    });
  }

  private async settle(db: DbOrTx, issuanceId: string, how: string): Promise<void> {
    await db
      .updateTable('git_credential_issuances')
      .set({ revocation_settled_at: sql<Date>`now()` })
      .where('id', '=', issuanceId)
      .where('revocation_settled_at', 'is', null)
      .execute();
    this.logger.info('sandbox token revocation settled', { issuanceId, how });
  }
}
