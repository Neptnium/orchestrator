import { Inject, Injectable } from '@nestjs/common';
import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  grantedSourceControlMatches,
  isRepositoryGranted,
  rankSourceControlConnections,
  repositoryFromPath,
  type RepositoryGrantRule,
  type SourceControlCoverage,
  type SourceControlRepository,
} from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import {
  grantableConnection,
  grantsByOrganization,
} from '../organizations/repository-grant-store.js';
import {
  GitHostError,
  type GitHostProvider,
  type Repository,
} from '../git-host/git-host-provider.js';
import { UnconfiguredGitHostProvider } from '../git-host/unconfigured-git-host-provider.js';
import { environmentConnectionImported } from './environment-connection.js';
import {
  SOURCE_CONTROL_PROVIDER_KITS,
  type SourceControlProviderKit,
} from './source-control-kit.js';
import { gitSourceControlProvider, type SourceControlProvider } from './source-control-provider.js';
import {
  candidateOf,
  recordOfRow,
  type SourceControlConnectionRecord,
} from './source-control-records.js';

/** A connection that may serve a repository, with the repository on its provider. */
export interface SourceControlServing {
  /** The connection's provider. */
  provider: SourceControlProvider;
  /** The repository, as the connection's provider names it. */
  repository: SourceControlRepository;
  /** How well the connection is known to reach it. */
  coverage: SourceControlCoverage;
}

/** A connection that may serve a repository, before its client is built. */
export interface SourceControlRecordMatch {
  /** The connection. */
  record: SourceControlConnectionRecord;
  /** The repository, as the connection's provider names it. */
  repository: SourceControlRepository;
  /** How well the connection is known to reach it. */
  coverage: SourceControlCoverage;
}

/**
 * Orders connections for a repository URL, best first, without building
 * their clients (`rankSourceControlConnections`).
 *
 * @param repoUrl - Repository URL of a project or session.
 * @param records - Connections, from {@link SourceControlRegistry.connections}.
 * @param grants - Rules restricting the ranking to one organization, or absent during migration.
 * @returns The connections of the URL's host, best first.
 */
export function rankRecords(
  repoUrl: string,
  records: readonly SourceControlConnectionRecord[],
  grants?: readonly RepositoryGrantRule[],
): SourceControlRecordMatch[] {
  const matches = rankSourceControlConnections(
    repoUrl,
    records.map((record) => ({ ...candidateOf(record), ...grantableConnection(record), record })),
  );
  return (grants === undefined ? matches : grantedSourceControlMatches(matches, grants)).map(
    (match) => ({
      record: match.connection.record,
      repository: match.repository,
      coverage: match.coverage,
    }),
  );
}

/** Message of the error a repository without a connection gets. */
const NOT_CONFIGURED_MESSAGE = 'No source control connection serves this repository';

/** The chosen connection resolved a repository the organization cannot use. */
export class CanonicalRepositoryNotGranted extends GitHostError {
  /** Uses the normal not-configured response while allowing the poller to back off. */
  constructor() {
    super('not_configured', NOT_CONFIGURED_MESSAGE);
  }
}

/**
 * Chooses which connection serves a repository, and builds its client.
 *
 * @remarks
 * Replaces the single `GIT_HOST_PROVIDER` (docs/protocol.md, "The server
 * side"). Each use reads the connections from Postgres, adds the ones the
 * kits declare from the environment (the `ORCH_GITHUB_*` App), and ranks
 * them with `rankSourceControlConnections`: same host or nothing, then
 * coverage of the repository itself, then the settings before the
 * environment, then the oldest. The choice is never stored. Clients are
 * cached per connection id and `updatedAt`, which only holds rebuildable
 * state (tokens, ETags).
 */
@Injectable()
export class SourceControlRegistry {
  private readonly logger: JsonLogger;
  private readonly kits: ReadonlyMap<string, SourceControlProviderKit>;
  private readonly clients = new Map<string, { key: string; git: Promise<GitHostProvider> }>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SOURCE_CONTROL_PROVIDER_KITS) kits: readonly SourceControlProviderKit[],
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('source-control');
    this.kits = new Map(kits.map((kit) => [kit.provider, kit]));
  }

  /**
   * Returns the kit of a provider.
   *
   * @param provider - The provider.
   * @returns Its kit, or null when this server has none (a provider it does not know).
   */
  kit(provider: string): SourceControlProviderKit | null {
    return this.kits.get(provider) ?? null;
  }

  /**
   * Lists the connections in use: the stored ones that are not removed, and
   * the environment's, oldest first.
   *
   * @param db - Connection or transaction; the registry's own by default.
   * @returns The connections.
   */
  async connections(db: DbOrTx = this.db): Promise<SourceControlConnectionRecord[]> {
    const rows = await db
      .selectFrom('source_control_connections')
      .selectAll()
      .where('removed_at', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const stored = rows.map(recordOfRow);
    const environment = await this.environmentRecords(db);
    return [...stored, ...environment].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  /**
   * Reads one connection in use.
   *
   * @param id - Connection id.
   * @param db - Connection or transaction; the registry's own by default.
   * @returns The connection, or null when there is none (or it was removed).
   */
  async connection(
    id: string,
    db: DbOrTx = this.db,
  ): Promise<SourceControlConnectionRecord | null> {
    const found = (await this.environmentRecords(db)).find((record) => record.id === id);
    if (found !== undefined) return found;
    const row = await db
      .selectFrom('source_control_connections')
      .selectAll()
      .where('id', '=', id)
      .where('removed_at', 'is', null)
      .executeTakeFirst();
    return row === undefined ? null : recordOfRow(row);
  }

  /**
   * Reads the connections the environment configures, through the kits.
   *
   * @remarks
   * Once the environment's GitHub App is imported as a stored connection
   * (`importEnvironmentGitHubApp`), the stored row answers for its id, in
   * use or removed: the record of the variables is left out, so variables
   * still set do not serve it a second time or bring it back.
   *
   * @param db - Connection or transaction of the read.
   * @returns The connections of the environment that are still served from it.
   */
  private async environmentRecords(db: DbOrTx): Promise<SourceControlConnectionRecord[]> {
    const records: SourceControlConnectionRecord[] = [];
    for (const kit of this.kits.values()) {
      records.push(...((await kit.environmentConnections?.(db)) ?? []));
    }
    if (!records.some(({ id }) => id === ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)) return records;
    return (await environmentConnectionImported(db))
      ? records.filter(({ id }) => id !== ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID)
      : records;
  }

  /**
   * Tells whether any connection is in use, so the pull request sync knows
   * whether there is anything to follow.
   *
   * @returns True when one is.
   */
  async hasConnections(): Promise<boolean> {
    if ((await this.environmentRecords(this.db)).length > 0) return true;
    const row = await this.db
      .selectFrom('source_control_connections')
      .select('id')
      .where('removed_at', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Orders the connections that may serve a repository URL, best first,
   * with their providers.
   *
   * @param repoUrl - Repository URL of a project or session.
   * @param organizationId - The project organization, or null for a personal session.
   * @param providerKind - Restricts lookup to one provider when supplied.
   * @returns The connections of the URL's host; empty when none is
   *   (`not_configured`).
   */
  async forRepository(
    repoUrl: string,
    organizationId: string | null,
    providerKind?: string,
  ): Promise<SourceControlServing[]> {
    if (organizationId === null) return [];
    const [records, grants] = await Promise.all([
      this.connections(),
      grantsByOrganization(this.db, [organizationId]),
    ]);
    const servings: SourceControlServing[] = [];
    for (const match of rankRecords(repoUrl, records, grants.get(organizationId) ?? [])) {
      if (providerKind !== undefined && match.record.provider !== providerKind) continue;
      servings.push({
        provider: await this.provider(match.record),
        repository: match.repository,
        coverage: match.coverage,
      });
    }
    return servings;
  }

  /**
   * Resolves the canonical repository and verifies its current grant before use.
   *
   * @param serving - Connection selected for the URL path.
   * @param organizationId - Organization seeking access.
   * @param signal - Abort signal for provider resolution.
   * @returns The resolved repository and a check for subsequent provider resolution.
   * @throws GitHostError when resolution fails or the canonical path is not covered.
   */
  async resolveGranted(
    serving: SourceControlServing,
    organizationId: string,
    signal?: AbortSignal,
  ): Promise<{ found: Repository; assertCovered: (repository: SourceControlRepository) => void }> {
    const { provider, repository } = serving;
    const found = await provider.repositories.getRepository(repository, {
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    const [current, grants] = await Promise.all([
      this.connection(provider.connectionId),
      grantsByOrganization(this.db, [organizationId]),
    ]);
    const bound = grantableConnection(provider.connection);
    const assertCovered = (canonical: SourceControlRepository): void => {
      if (
        current !== null &&
        grantableConnection(current).identity === bound.identity &&
        isRepositoryGranted(grants.get(organizationId) ?? [], bound, canonical)
      )
        return;
      this.logger.warn('canonical repository is outside the grant', {
        connectionId: provider.connectionId,
        stored: `${repository.owner}/${repository.name}`,
        canonical: `${canonical.owner}/${canonical.name}`,
      });
      throw new CanonicalRepositoryNotGranted();
    };
    const canonical = repositoryFromPath(`${found.owner}/${found.name}`);
    if (canonical === null) throw new CanonicalRepositoryNotGranted();
    assertCovered(canonical);
    return { found, assertCovered };
  }

  /**
   * Runs an operation on the connection that serves a repository, moving to
   * the next one only when the provider says the connection is not
   * installed on the repository (`GitHostError.notInstalled`).
   *
   * @remarks
   * Any other failure is that connection's answer: no silent switch on an
   * outage. When every connection is refused, the first one's refusal is
   * thrown (`repository_unavailable`, which says more than
   * `not_configured`).
   *
   * @param repoUrl - Repository URL of a project or session.
   * @param organizationId - The project organization, or null for a personal session.
   * @param use - The operation, given the serving connection.
   * @param signal - Abort signal for canonical resolution.
   * @param providerKind - Restricts lookup to one provider when supplied.
   * @returns What `use` returned.
   * @throws GitHostError `not_configured` when no connection is on the URL's
   *   host, and whatever `use` threw.
   */
  async useRepository<T>(
    repoUrl: string,
    organizationId: string | null,
    use: (
      serving: SourceControlServing & {
        canonical: Repository;
        assertCovered: (repository: SourceControlRepository) => void;
      },
    ) => Promise<T>,
    signal?: AbortSignal,
    providerKind?: string,
  ): Promise<T> {
    const servings = await this.forRepository(repoUrl, organizationId, providerKind);
    if (organizationId === null || servings.length === 0)
      throw new GitHostError('not_configured', NOT_CONFIGURED_MESSAGE);
    let first: GitHostError | null = null;
    for (const serving of servings) {
      try {
        const { found, assertCovered } = await this.resolveGranted(serving, organizationId, signal);
        return await use({ ...serving, canonical: found, assertCovered });
      } catch (error) {
        if (!(error instanceof GitHostError) || !error.notInstalled) throw error;
        first ??= error;
        this.logger.info('connection not installed on the repository; trying the next one', {
          connectionId: serving.provider.connectionId,
          repository: `${serving.repository.owner}/${serving.repository.name}`,
        });
      }
    }
    throw first ?? new GitHostError('not_configured', NOT_CONFIGURED_MESSAGE);
  }

  /**
   * Builds (or reuses) the provider of a connection.
   *
   * @param record - The connection.
   * @returns Its provider. A connection whose kit is missing or whose client
   *   cannot be built answers every operation with a `GitHostError`.
   */
  async provider(record: SourceControlConnectionRecord): Promise<SourceControlProvider> {
    return gitSourceControlProvider(record, await this.git(record));
  }

  /**
   * Builds (or reuses) the provider of a connection by id.
   *
   * @param id - Connection id.
   * @returns Its provider, or null when the connection is not in use.
   */
  async providerById(id: string): Promise<SourceControlProvider | null> {
    const record = await this.connection(id);
    return record === null ? null : this.provider(record);
  }

  /**
   * Forgets the client of a connection, so the next use builds it again.
   *
   * @param id - Connection id.
   */
  forget(id: string): void {
    this.clients.delete(id);
  }

  private async git(record: SourceControlConnectionRecord): Promise<GitHostProvider> {
    const key = `${record.updatedAt.getTime()}:${record.authorizationRevision ?? ''}:${grantableConnection(record).identity ?? ''}`;
    const cached = this.clients.get(record.id);
    if (cached?.key === key) return cached.git;
    const kit = this.kits.get(record.provider);
    const git =
      kit === undefined
        ? Promise.resolve<GitHostProvider>(new UnconfiguredGitHostProvider())
        : kit.build(record).catch((error: unknown) => {
            this.logger.warn('source control connection cannot be used', {
              connectionId: record.id,
              provider: record.provider,
              error: error instanceof Error ? error.message : String(error),
            });
            // Not cached: the next use tries again (a key restored, a secret replaced).
            this.clients.delete(record.id);
            return new UnconfiguredGitHostProvider({
              name: record.provider,
              configured: true,
              failure: () =>
                new GitHostError(
                  'unauthorized',
                  'The server cannot open the secrets of this source control connection',
                ),
            });
          });
    this.clients.set(record.id, { key, git });
    return git;
  }
}
