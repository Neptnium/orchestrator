import type { SourceControlProviderKind, SourceControlRepositoryInventory } from '@app/protocol';
import type { DbOrTx } from '../db/database.js';
import type { GitHostProvider } from '../git-host/git-host-provider.js';
import type { SourceControlConnectionRecord } from './source-control-records.js';

/** Injection token of the provider kits: a `readonly SourceControlProviderKit[]`. */
export const SOURCE_CONTROL_PROVIDER_KITS = Symbol('SOURCE_CONTROL_PROVIDER_KITS');

/**
 * What a provider plugs into the generic source control code: one kit per
 * provider (GitHub, GitLab).
 *
 * @remarks
 * The registry, the check route, the hourly check and the cleanup of
 * removed connections dispatch on the connection's provider to its kit.
 * Everything specific to a provider stays in its kit: how its client is
 * built from a stored connection (and its sealed secrets), how it is
 * checked, and how its grant is revoked.
 */
export interface SourceControlProviderKit {
  /** The provider this kit serves. */
  readonly provider: SourceControlProviderKind;

  /**
   * Builds the git operations of a connection of this provider.
   *
   * @remarks
   * The registry caches the result per connection id and `updatedAt`, and
   * builds again when either changes: the client may keep rebuildable
   * caches (tokens, ETags), never a choice.
   *
   * @param record - The connection.
   * @returns Its `GitHostProvider`.
   * @throws Error when it cannot be built (its secrets do not open): the
   *   registry then answers every operation with a `GitHostError`.
   */
  build(record: SourceControlConnectionRecord): Promise<GitHostProvider>;

  /**
   * Lists repository names visible to the connection for the instance-admin settings page.
   * @param record - The active connection.
   * @param signal - Aborts the provider calls.
   * @returns The bounded inventory, without credentials or repository contents.
   */
  listRepositories?(
    record: SourceControlConnectionRecord,
    signal: AbortSignal,
  ): Promise<SourceControlRepositoryInventory>;

  /**
   * Asks the provider about a connection of this provider and stores what it
   * learned: status and reason, details, capabilities, limitations, reach,
   * `checked_at`.
   *
   * @param connectionId - The connection; a stored one, or the environment's.
   * @param signal - Aborts the provider's calls.
   * @throws Error only when Postgres fails: a failure of the provider is
   *   stored as the connection's status.
   */
  check(connectionId: string, signal?: AbortSignal): Promise<void>;

  /**
   * Revokes what the provider granted the connection, before the cleanup of
   * a removed connection deletes its secrets (GitLab's OAuth grant). Absent
   * when there is nothing to revoke (a GitHub App stays on GitHub).
   *
   * @param connectionId - The removed connection.
   * @throws Error when the revocation failed and should be retried.
   */
  revokeGrant?(connectionId: string): Promise<void>;

  /**
   * The connections of this provider that come from the environment and
   * have no row (the App of the `ORCH_GITHUB_*` variables), as they stand
   * now. Absent when the provider has none.
   *
   * @param db - Connection or transaction of the registry read.
   * @returns The connections.
   */
  environmentConnections?(db: DbOrTx): Promise<readonly SourceControlConnectionRecord[]>;
}
