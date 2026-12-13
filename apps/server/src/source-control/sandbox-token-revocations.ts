import type { DbOrTx, Tx } from '../db/database.js';
import type { ProviderTokenRef, RepositoryCredential } from '../git-host/git-host-provider.js';

/**
 * Injection token of the {@link SandboxTokenRevocations}: what the git
 * credential route uses for tokens a provider can revoke by id (GitLab's
 * deploy tokens and project access tokens).
 */
export const SANDBOX_TOKEN_REVOCATIONS = Symbol('SANDBOX_TOKEN_REVOCATIONS');

/**
 * The life of the sandbox tokens a provider can revoke by id
 * (docs/protocol.md, "Repository credentials on GitLab", "Issuing and
 * revoking"), as the git credential route drives it.
 *
 * @remarks
 * For each credential with a `providerToken`, in the transaction that marks
 * its `git_credential_issuances` row issued, the route calls
 * {@link SandboxTokenRevocations.recordIssued}: the token's id (never its
 * value) is stored and its revocation scheduled at the credential's
 * `expiresAt`. A push credential is asked inside
 * {@link SandboxTokenRevocations.issueExclusive}, which runs a session's
 * issuances one at a time and names the token to rotate. Ending a session
 * revokes its tokens at once, and so does removing their connection.
 */
export interface SandboxTokenRevocations {
  /**
   * Runs the issuance of a session's push credential with no other issuance
   * or revocation of that session at the same time, and gives it the
   * session's current push token of the connection to rotate (null: none,
   * create one). Rotating a token that was already rotated would make GitLab
   * revoke its whole family, so two requests must never rotate the same one.
   *
   * @param input - The session, the connection, and a signal that gives up
   *   waiting (issuances wait for a bounded number of database slots).
   * @param issue - The issuance, given the token to rotate.
   * @returns What `issue` returns.
   * @throws GitHostError `timeout` when the signal aborts before it starts.
   */
  issueExclusive<T>(
    input: { sessionId: string; connectionId: string; signal?: AbortSignal },
    issue: (rotate: ProviderTokenRef | null) => Promise<T>,
  ): Promise<T>;

  /**
   * Records an issued credential's provider token on its issuance row and
   * schedules its revocation at the credential's `expiresAt`; when the
   * credential replaced `rotated`, that token's row is settled (the provider
   * revoked it). Nothing for a credential without a provider token.
   *
   * @param tx - The transaction that marks the row issued.
   * @param input - The row, the credential, the token it was asked to
   *   rotate, and `revokeNow`: revoke it at once instead of at its expiry
   *   (its connection was removed while it was issued, so it is never handed
   *   out).
   */
  recordIssued(
    tx: Tx,
    input: {
      issuanceId: string;
      credential: RepositoryCredential;
      rotated: ProviderTokenRef | null;
      revokeNow?: boolean;
    },
  ): Promise<void>;

  /**
   * Revokes at once every outstanding token of a session (it ended) or of a
   * connection (it was removed).
   *
   * @param db - Connection or transaction.
   * @param scope - The session or the connection.
   */
  revokeOutstanding(
    db: DbOrTx,
    scope: { sessionId: string } | { connectionId: string },
  ): Promise<void>;
}
