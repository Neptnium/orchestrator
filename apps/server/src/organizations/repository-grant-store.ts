import {
  isRepositoryGranted,
  sourceControlConnectionIdentity,
  type GrantableConnection,
  type RepositoryGrantRule,
  type SourceControlRepository,
} from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx, Tx } from '../db/database.js';
import type { SourceControlConnectionRecord } from '../source-control/source-control-records.js';

/**
 * Identifies the current App or verified OAuth account behind a connection.
 *
 * @param record - Current source control connection.
 * @returns The connection id and identity, or a null identity while unverified.
 */
export function grantableConnection(record: SourceControlConnectionRecord): GrantableConnection {
  const { provider, repositoryHost, id, details } = record;
  let identity: string | null = null;
  if (provider === 'github' && typeof details['appId'] === 'string') {
    identity = sourceControlConnectionIdentity({
      provider,
      repositoryHost,
      appId: details['appId'],
    });
  } else if (provider === 'gitlab' && typeof details['applicationId'] === 'string') {
    const user = details['user'];
    if (typeof user === 'object' && user !== null && 'id' in user && typeof user.id === 'string') {
      identity = sourceControlConnectionIdentity({
        provider,
        repositoryHost,
        appId: details['applicationId'],
        accountId: user.id,
      });
    }
  }
  return { id, identity };
}

/**
 * Loads grant rules for a set of organizations, grouped by organization.
 *
 * @param db - Database or transaction.
 * @param ids - Organization ids in scope.
 * @returns Grant rules keyed by organization id.
 */
export async function grantsByOrganization(
  db: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, RepositoryGrantRule[]>> {
  const grants = new Map<string, RepositoryGrantRule[]>();
  if (ids.length === 0) return grants;
  const rows = await db
    .selectFrom('repository_grants')
    .select([
      'organization_id',
      'connection_id as connectionId',
      'connection_identity as connectionIdentity',
      'pattern',
    ])
    .where('organization_id', 'in', ids)
    .execute();
  for (const { organization_id, ...grant } of rows) {
    const list = grants.get(organization_id);
    if (list === undefined) grants.set(organization_id, [grant]);
    else list.push(grant);
  }
  return grants;
}

/**
 * Tests the current grant rules for a repository.
 *
 * @param db - Database or transaction.
 * @param organizationId - Organization seeking access.
 * @param connection - Current connection identity.
 * @param repository - Provider-resolved repository.
 * @returns True if a current grant covers the repository.
 */
export async function repositoryIsGranted(
  db: DbOrTx,
  organizationId: string,
  connection: GrantableConnection,
  repository: SourceControlRepository,
): Promise<boolean> {
  const grants = await grantsByOrganization(db, [organizationId]);
  return isRepositoryGranted(grants.get(organizationId) ?? [], connection, repository);
}

/**
 * Serializes grant changes and credential settlement for an organization and connection.
 *
 * @param tx - Grant mutation or credential settlement transaction.
 * @param organizationId - Organization in scope.
 * @param connectionId - Connection in scope.
 * @param shared - Use a shared lock for credential settlement.
 */
export async function lockGrantScope(
  tx: Tx,
  organizationId: string,
  connectionId: string,
  shared = false,
): Promise<void> {
  const key = `orch.repository_grants.${organizationId}.${connectionId}`;
  if (shared)
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`.execute(tx);
  else await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
}
