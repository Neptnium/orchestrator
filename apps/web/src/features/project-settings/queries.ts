import { PolicySettingsSchema, type Project } from '@app/protocol';
import { organizationKeys } from '../organizations/access';
import { queryOptions } from '@tanstack/react-query';
import { apiJson } from '../../lib/http';
import { fetchCues, fetchEnvironment, fetchInheritedEnvironment } from './api';

/*
 * Queries of the settings modal. The project itself and the driver catalog
 * are the projects feature's queries (`projectQuery`, `projectDriversQuery`),
 * so a change made here shows in the sidebar at once. The environment list
 * holds names and dates only: a value never enters the cache.
 */

/** Query keys of the settings modal's own resources. */
export const settingsKeys = {
  all: ['project-settings'] as const,
  environment: (projectId: string) => ['project-settings', projectId, 'environment'] as const,
  cues: (projectId: string) => ['project-settings', projectId, 'cues'] as const,
};

/**
 * Query of a project's environment variables (names, `set`, dates).
 *
 * @param projectId - Project id.
 * @returns Query options for `GET /api/projects/:id/environment`.
 */
export function environmentQuery(projectId: string) {
  return queryOptions({
    queryKey: settingsKeys.environment(projectId),
    queryFn: () => fetchEnvironment(projectId),
  });
}

/**
 * Query of a project's cues, oldest first.
 *
 * @param projectId - Project id.
 * @returns Query options for `GET /api/projects/:id/cues`.
 */
export function cuesQuery(projectId: string) {
  return queryOptions({
    queryKey: settingsKeys.cues(projectId),
    queryFn: () => fetchCues(projectId),
  });
}

/**
 * Query of organization variables inherited by a project.
 *
 * @param project - Project and its organization, when supported.
 * @returns Browser-safe shared variable query options.
 */
export function inheritedEnvironmentQuery(project: Project) {
  return queryOptions({
    queryKey: [...organizationKeys.secrets(project.organizationId ?? ''), 'inherited', project.id],
    enabled: project.organizationId !== undefined,
    queryFn: () => fetchInheritedEnvironment(project.id),
  });
}

/**
 * Query of an organization's policy, which a project inherits its sandbox
 * size from. Any member may read it (`organization.read`). The key is the
 * one the settings pages that edit the policy use, so a change saved there
 * shows here.
 *
 * @param organizationId - The project's organization.
 * @returns Query options for `GET /api/organizations/:id/policies`.
 */
export function organizationPolicyQuery(organizationId: string) {
  return queryOptions({
    queryKey: ['policies', organizationId] as const,
    queryFn: () =>
      apiJson('GET', `/api/organizations/${organizationId}/policies`, PolicySettingsSchema),
    retry: false,
  });
}
