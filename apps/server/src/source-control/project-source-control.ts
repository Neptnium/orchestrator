import type { ProjectSourceControl } from '@app/protocol';
import type { DbOrTx } from '../db/database.js';
import { grantsByOrganization } from '../organizations/repository-grant-store.js';
import { activePushRefusals, pushRefusalRepository } from './push-refusals.js';
import { rankRecords, type SourceControlRegistry } from './source-control-registry.js';

/**
 * Describes the connection that serves each repository URL
 * (`Project.sourceControl`), as the ranking stands now.
 *
 * @remarks
 * The head of `rankSourceControlConnections` for each URL. While the
 * provider's refusal of push credentials for that repository holds
 * (`isPushRefusalActive`), `repository_push` is left out of its capabilities
 * and `push_refused` added to its limitations. One read of the connections
 * and one of the refusals, whatever the number of URLs.
 *
 * @param db - Connection or transaction.
 * @param registry - The source control registry.
 * @param projects - Projects whose source control is described.
 * @returns The description of each project; null when no connection serves it.
 */
export async function describeSourceControl(
  db: DbOrTx,
  registry: SourceControlRegistry,
  projects: readonly { id: string; repoUrl: string; organizationId?: string | undefined }[],
): Promise<Map<string, ProjectSourceControl | null>> {
  const described = new Map<string, ProjectSourceControl | null>();
  if (projects.length === 0) return described;
  const [records, grants] = await Promise.all([
    registry.connections(db),
    grantsByOrganization(db, [
      ...new Set(projects.flatMap((project) => project.organizationId ?? [])),
    ]),
  ]);
  const heads = new Map(
    projects.map((project) => [
      project.id,
      rankRecords(project.repoUrl, records, grants.get(project.organizationId ?? '') ?? [])[0] ??
        null,
    ]),
  );
  const connectionIds = [...new Set([...heads.values()].flatMap((head) => head?.record.id ?? []))];
  const refused = await activePushRefusals(db, connectionIds);
  for (const [url, head] of heads) {
    if (head === null) {
      described.set(url, null);
      continue;
    }
    const { record, repository } = head;
    const pushRefused = refused.has(`${record.id} ${pushRefusalRepository(repository)}`);
    described.set(url, {
      connectionId: record.id,
      provider: record.provider,
      vcs: record.vcs,
      displayName: record.displayName,
      status: record.status,
      capabilities: pushRefused
        ? record.capabilities.filter((capability) => capability !== 'repository_push')
        : record.capabilities,
      limitations: pushRefused
        ? [
            ...record.limitations,
            {
              capability: 'repository_push',
              reason: 'push_refused',
              message:
                'The provider refused a push credential for this repository in the last hour',
            },
          ]
        : record.limitations,
    });
  }
  return described;
}
