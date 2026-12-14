import type { Tx } from '../db/database.js';
import type { ProviderTokenRef, RepositoryCredential } from '../git-host/git-host-provider.js';

/**
 * Injection token of the {@link SandboxTokenRevocations} used by the
 * credential route and lifecycle writers.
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
 * Records revocable sandbox tokens and queues their provider revocation
 * (docs/protocol.md, "Git credentials").
 *
 * @remarks
 * A push credential is asked inside
 * {@link SandboxTokenRevocations.issueExclusive}: a session's issuances run
 * one at a time, each is given the token to rotate, and records the token it
 * got before the next one starts. The worker uses GitLab token IDs and
 * sealed GitHub bearers. {@link SandboxTokenRevocations.recordIssued}
 * schedules cleanup when it records the issuance. A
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
    input: {
      sessionId: string;
      connectionId: string;
      issuanceId: string;
      deadline?: number;
      providerProjectId?: string;
      operation?: 'fetch' | 'push';
    },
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
   * Records the data required to revoke a credential and schedules settlement
   * at its expiry, unless {@link SandboxTokenRevocations.issueExclusive}
   * already did.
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
