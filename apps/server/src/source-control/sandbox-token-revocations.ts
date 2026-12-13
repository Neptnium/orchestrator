import type { Tx } from '../db/database.js';
import type { ProviderTokenRef, RepositoryCredential } from '../git-host/git-host-provider.js';

/**
 * Injection token of the {@link SandboxTokenRevocations}: what the git
 * credential route uses for tokens a provider can revoke by id (GitLab's
 * deploy tokens and project access tokens).
 */
export const SANDBOX_TOKEN_REVOCATIONS = Symbol('SANDBOX_TOKEN_REVOCATIONS');

/** A lifecycle change that invalidates a set of sandbox git credentials. */
export type SandboxTokenRevocationScope =
  | { sessionId: string; reason?: 'session_ended' | 'session_deleted' | 'session_transferred' }
  | { sandboxId: string }
  | { projectId: string }
  | { organizationId: string; ownerId?: string }
  | { connectionId: string };

/**
 * The life of the sandbox tokens a provider can revoke by id
 * (docs/protocol.md, "Repository credentials on GitLab", "Issuing and
 * revoking"), as the git credential route drives it.
 *
 * @remarks
 * A push credential is asked inside
 * {@link SandboxTokenRevocations.issueExclusive}: a session's issuances run
 * one at a time, each is given the token to rotate, and records the token it
 * got before the next one starts. Every credential with a `providerToken` is
 * recorded (its id, never its value) with its revocation scheduled at its
 * `expiresAt`, by {@link SandboxTokenRevocations.recordIssued} in the
 * transaction that marks its issuance row issued if it was not already. A
 * token that is not handed out (its connection was removed, or its session
 * ended, while it was issued) is revoked at once
 * ({@link SandboxTokenRevocations.revokeIssuedNow}). Lifecycle changes record
 * revocation intent and queue outstanding tokens in the same transaction.
 */
export interface SandboxTokenRevocations {
  /**
   * Runs the issuance of a session's push credential with no other issuance
   * or revocation of that session at the same time, gives it the session's
   * current push token of the connection to rotate (null: none, create one),
   * and records the token it got on its issuance row before the next one
   * starts. Rotating a token that was already rotated would make GitLab
   * revoke its whole family, so two requests must never rotate the same one.
   *
   * @param input - The session, the connection, the issuance row, and the
   *   deadline (milliseconds since the epoch) after which it stops waiting:
   *   for one of a bounded number of database slots, and for the session's
   *   lock.
   * @param issue - The issuance, given the token to rotate.
   * @returns What `issue` returns.
   * @throws GitHostError `timeout` when the deadline passes before it starts;
   *   whatever `issue` throws.
   */
  issueExclusive<T extends { credential: RepositoryCredential }>(
    input: { sessionId: string; connectionId: string; issuanceId: string; deadline?: number },
    issue: (rotate: ProviderTokenRef | null) => Promise<T>,
  ): Promise<T>;

  /**
   * Runs work in a transaction that holds a session's token lock, the lock
   * its issuances and rotations hold from the provider's call to their
   * bookkeeping: the settlement of a push credential, which must see any
   * rotation of its token in flight once it is recorded.
   *
   * @param input - The session, and the deadline (milliseconds since the
   *   epoch) after which it stops waiting for a slot and for the lock.
   * @param run - The work, given the transaction.
   * @returns What `run` returns.
   * @throws GitHostError `timeout` when the deadline passes before it holds
   *   the lock; whatever `run` throws.
   */
  withSessionLock<R>(
    input: { sessionId: string; deadline?: number },
    run: (tx: Tx) => Promise<R>,
  ): Promise<R>;

  /**
   * Records an issued credential's provider token on its issuance row and
   * schedules its revocation at the credential's `expiresAt`, unless
   * {@link SandboxTokenRevocations.issueExclusive} already did. Nothing for a
   * credential without a provider token.
   *
   * @param tx - The transaction that marks the row issued.
   * @param input - The row and the credential.
   */
  recordIssued(
    tx: Tx,
    input: { issuanceId: string; credential: RepositoryCredential; connectionId?: string },
  ): Promise<void>;

  /**
   * Revokes at once the token recorded on an issuance row: it is not handed
   * out.
   *
   * @param tx - The transaction that settles the issuance.
   * @param issuanceId - The issuance row.
   */
  revokeIssuedNow(tx: Tx, issuanceId: string): Promise<void>;

  /**
   * Invalidates outstanding and pending credentials at a lifecycle change
   * and queues revocation of any provider tokens already recorded.
   *
   * @param tx - The lifecycle change's transaction.
   * @param scope - The resource whose access ended.
   */
  revokeOutstanding(tx: Tx, scope: SandboxTokenRevocationScope): Promise<void>;
}
