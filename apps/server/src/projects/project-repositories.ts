import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  type AddProjectRepository,
  defaultWorkspaceFolder,
  exactGrantPattern,
  hasSourceControlCapability,
  isRepositoryGranted,
  type ProjectRepository,
  type ProjectRepositoryOption,
  repositoryFromPath,
  RepositoryGrantPatternSchema,
  type SourceControlRepository,
} from '@app/protocol';
import type { Selectable } from 'kysely';
import type { Tx, DbOrTx } from '../db/database.js';
import type { ProjectRepositoriesTable } from '../db/schema.js';
import { GitHostError, type Repository } from '../git-host/git-host-provider.js';
import {
  grantableConnection,
  grantsByOrganization,
} from '../organizations/repository-grant-store.js';
import {
  rankRecords,
  type SourceControlRegistry,
} from '../source-control/source-control-registry.js';
import { FALLBACK_DEFAULT_BRANCH, type DefaultBranchResolver } from './default-branch.js';

/**
 * Maps the stored checkout to its API and session snapshot shape.
 * @param row - Stored repository.
 * @returns The checkout configuration.
 */
export function toProjectRepository(row: Selectable<ProjectRepositoriesTable>): ProjectRepository {
  return {
    id: row.id,
    connectionId: row.connection_id,
    repoUrl: row.repo_url,
    fullName: row.full_name,
    defaultBranch: row.default_branch,
    defaultBranchAuto: row.default_branch_auto,
    folderName: row.folder_name,
    primary: row.is_primary,
  };
}

/**
 * Reads a project's checkout list in stable order.
 * @param db - Connection or transaction.
 * @param projectId - Authorized project.
 * @returns The repository list, primary first.
 */
export async function projectRepositories(
  db: DbOrTx,
  projectId: string,
): Promise<ProjectRepository[]> {
  const rows = await db
    .selectFrom('project_repositories')
    .selectAll()
    .where('project_id', '=', projectId)
    .orderBy('is_primary', 'desc')
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map(toProjectRepository);
}

/**
 * Copies the checkout branch to the primary row after updating the legacy project columns.
 * @param tx - Transaction holding the project lock.
 * @param project - Updated project and its compatibility fields.
 */
export async function syncPrimaryBranch(
  tx: Tx,
  project: { id: string; default_branch: string; default_branch_auto: boolean },
): Promise<void> {
  await tx
    .updateTable('project_repositories')
    .set({
      default_branch: project.default_branch,
      default_branch_auto: project.default_branch_auto,
    })
    .where('project_id', '=', project.id)
    .where('is_primary', '=', true)
    .execute();
}

/**
 * Refuses workspace folders that would collide even on a case-insensitive filesystem.
 * @param repositories - Checkout list without the repository being edited.
 * @param folderName - Proposed folder.
 * @throws ConflictException for a duplicate.
 */
export function requireUniqueFolder(
  repositories: readonly ProjectRepository[],
  folderName: string,
): void {
  if (
    repositories.some(
      (repository) => repository.folderName.toLowerCase() === folderName.toLowerCase(),
    )
  ) {
    throw new ConflictException('Workspace folder names must be unique in the project');
  }
}

/**
 * Resolves a URL on the specified connection and checks the canonical repository grant.
 * @param registry - Source control registry.
 * @param organizationId - Organization seeking access.
 * @param connectionId - Selected connection.
 * @param repoUrl - URL to resolve.
 * @returns The granted canonical repository.
 */
async function connectedRepository(
  registry: SourceControlRegistry,
  organizationId: string,
  connectionId: string,
  repoUrl: string,
): Promise<Repository> {
  const serving = (await registry.forRepository(repoUrl, organizationId)).find(
    ({ provider }) => provider.connectionId === connectionId,
  );
  if (serving === undefined)
    throw new GitHostError('not_configured', 'The connection does not serve this repository');
  return (await registry.resolveGranted(serving, organizationId)).found;
}

/**
 * Looks up the current default branch. The caller keeps its saved branch if the host is unavailable.
 * @param registry - Source control registry.
 * @param branches - Public repository branch resolver.
 * @param organizationId - Organization allowed to use the connection.
 * @param repoUrl - Stored repository URL.
 * @param connectionId - Selected connection, or null for a plain URL.
 * @returns The remote default, or null if it could not be read.
 */
export async function lookupRepositoryBranch(
  registry: SourceControlRegistry,
  branches: DefaultBranchResolver,
  organizationId: string,
  repoUrl: string,
  connectionId: string | null,
): Promise<string | null> {
  if (connectionId === null) return branches.lookup(repoUrl);
  try {
    return (await connectedRepository(registry, organizationId, connectionId, repoUrl))
      .defaultBranch;
  } catch (error) {
    if (!(error instanceof GitHostError)) throw error;
    return null;
  }
}

/** A canonical repository verified by an instance admin's selected connection. */
export interface ProjectGrantVerification {
  /** Selected connection id. */
  id: string;
  /** Current grant identity, checked again when the project is written. */
  identity: string;
  /** Repository returned by the provider. */
  repository: SourceControlRepository;
}

async function verifyRepositoryForGrant(
  registry: SourceControlRegistry,
  connectionId: string,
  repoUrl: string,
): Promise<{ found: Repository; verified: ProjectGrantVerification }> {
  const record = await registry.connection(connectionId);
  if (
    record === null ||
    record.status !== 'connected' ||
    !hasSourceControlCapability(record, 'repository_fetch')
  )
    throw new GitHostError('not_configured', 'The connection cannot read repositories');
  const match = rankRecords(repoUrl, [record])[0];
  const { identity } = grantableConnection(record);
  if (match === undefined || identity === null)
    throw new GitHostError('not_configured', 'The connection does not serve this repository');
  const provider = await registry.provider(record);
  const found = await provider.repositories.getRepository(match.repository, {
    signal: AbortSignal.timeout(10_000),
  });
  const repository = repositoryFromPath(`${found.owner}/${found.name}`);
  if (
    repository === null ||
    !RepositoryGrantPatternSchema.safeParse(exactGrantPattern(repository)).success
  )
    throw new GitHostError('validation', 'The provider returned an invalid repository name');
  return { found, verified: { id: connectionId, identity, repository } };
}

/**
 * Resolves the selected connection and prepares a checkout outside the project lock.
 * @param registry - Source control registry.
 * @param branches - Public repository branch resolver.
 * @param organizationId - Organization selecting the repository.
 * @param input - Validated checkout input.
 * @param primary - Whether the checkout is the new project's primary.
 * @param instanceAdmin - Whether the caller can grant a repository on the selected connection.
 * @returns The checkout and any canonical repository verified for an exact grant.
 * @throws BadRequestException when a selected connection does not serve the URL.
 */
export async function prepareProjectRepository(
  registry: SourceControlRegistry,
  branches: DefaultBranchResolver,
  organizationId: string,
  input: AddProjectRepository,
  primary: boolean,
  instanceAdmin: boolean,
): Promise<{ repository: ProjectRepository; verified: ProjectGrantVerification | null }> {
  let fullName =
    new URL(input.repoUrl).pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '') ||
    'repository';
  let defaultBranch = input.defaultBranch;
  let repoUrl = input.repoUrl;
  let verified: ProjectGrantVerification | null = null;
  const connectionId = input.connectionId?.toLowerCase() ?? null;
  if (connectionId !== null) {
    try {
      let found: Repository;
      if (instanceAdmin) {
        ({ found, verified } = await verifyRepositoryForGrant(registry, connectionId, repoUrl));
        const canonical = `${found.owner}/${found.name}`;
        if (canonical.toLowerCase() !== fullName.toLowerCase()) {
          const url = new URL(repoUrl);
          url.pathname = canonical;
          repoUrl = url.href;
        }
      } else {
        found = await connectedRepository(registry, organizationId, connectionId, repoUrl);
      }
      fullName = `${found.owner}/${found.name}`;
      defaultBranch ??= found.defaultBranch;
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      throw new BadRequestException('The connection could not read this repository');
    }
  }
  return {
    verified,
    repository: {
      id: randomUUID(),
      connectionId,
      repoUrl,
      fullName,
      defaultBranch: defaultBranch ?? (await branches.lookup(repoUrl)) ?? FALLBACK_DEFAULT_BRANCH,
      defaultBranchAuto: input.defaultBranch === undefined,
      folderName: input.folderName ?? defaultWorkspaceFolder(fullName),
      primary,
    },
  };
}

/**
 * Stores a checkout in a project whose parent row is locked or newly created.
 * @param tx - Project transaction.
 * @param projectId - Project to attach to.
 * @param repository - Prepared checkout.
 */
export async function insertProjectRepository(
  tx: Tx,
  projectId: string,
  repository: ProjectRepository,
): Promise<void> {
  await tx
    .insertInto('project_repositories')
    .values({
      id: repository.id,
      project_id: projectId,
      connection_id: repository.connectionId,
      repo_url: repository.repoUrl,
      full_name: repository.fullName,
      default_branch: repository.defaultBranch,
      default_branch_auto: repository.defaultBranchAuto,
      folder_name: repository.folderName,
      is_primary: repository.primary,
    })
    .execute();
}

/**
 * Lists known repository names. Only instance admins can discover ungranted options.
 * @param db - Database.
 * @param registry - Source control registry.
 * @param organizationId - Organization selecting repositories.
 * @param instanceAdmin - Whether the caller can authorize a selected repository.
 * @returns Picker choices. A user can also enter a name covered by a wildcard grant.
 */
export async function projectRepositoryOptions(
  db: DbOrTx,
  registry: SourceControlRegistry,
  organizationId: string,
  instanceAdmin: boolean,
): Promise<ProjectRepositoryOption[]> {
  const [records, byOrganization] = await Promise.all([
    registry.connections(db),
    grantsByOrganization(db, [organizationId]),
  ]);
  const grants = byOrganization.get(organizationId) ?? [];
  return records.flatMap((record) => {
    const connection = grantableConnection(record);
    const rules = grants.filter(
      (grant) =>
        grant.connectionId === connection.id && grant.connectionIdentity === connection.identity,
    );
    if (
      record.status !== 'connected' ||
      connection.identity === null ||
      (rules.length === 0 && !instanceAdmin)
    )
      return [];
    const repositoryOrigin = `https://${record.repositoryHost}`;
    const names = new Set(
      rules.map(({ pattern }) => pattern).filter((pattern) => !pattern.includes('*')),
    );
    for (const { account, repositories } of record.reach ?? []) {
      if (repositories === null || repositories === 'all') continue;
      for (const name of repositories) names.add(`${account}/${name}`);
    }
    const repositories = [...names]
      .filter((name) => {
        const repository = repositoryFromPath(name);
        return (
          repository !== null &&
          (instanceAdmin || isRepositoryGranted(rules, connection, repository)) &&
          rankRecords(`${repositoryOrigin}/${name}`, [record], instanceAdmin ? undefined : rules)
            .length !== 0
        );
      })
      .sort();
    return [
      { connectionId: record.id, displayName: record.displayName, repositoryOrigin, repositories },
    ];
  });
}
