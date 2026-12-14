import { type Project, ProjectSettingsSchema } from '@app/protocol';
import type { ProjectRow } from '../db/schema.js';
import { projectAvatarOf } from './project-avatar.js';

/**
 * Converts a `projects` row to its API shape.
 *
 * @param row - Database row.
 * @returns The API representation.
 */
export function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    organizationId: row.organization_id,
    visibility: row.visibility,
    name: row.name,
    repoUrl: row.repo_url,
    defaultBranch: row.default_branch,
    defaultBranchAuto: row.default_branch_auto,
    branchPrefix: row.branch_prefix,
    color: row.color,
    initial: row.initial,
    repositoryAvatar: projectAvatarOf(row),
    settings: ProjectSettingsSchema.parse(row.settings),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    archivedAt: row.archived_at?.toISOString() ?? null,
  };
}
