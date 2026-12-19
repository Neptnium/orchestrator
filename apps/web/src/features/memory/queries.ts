import type { MemoryListQuery } from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { fetchMemory, fetchMemoryPolicy, fetchMemorySettings } from './api';

/** Root key of every memory query, invalidated after each change. */
export const MEMORY_QUERY_KEY = ['memory'] as const;

/**
 * Entries matching filters.
 *
 * @param query - Filters.
 * @returns Query options for `GET /api/memory`.
 */
export function memoryListQuery(query: MemoryListQuery) {
  return queryOptions({
    queryKey: [...MEMORY_QUERY_KEY, 'list', query] as const,
    queryFn: ({ signal }) => fetchMemory(query, signal),
  });
}

/**
 * A project's memory settings.
 *
 * @param projectId - Project.
 * @returns Query options for `GET /api/projects/:id/memory/settings`.
 */
export function memorySettingsQuery(projectId: string) {
  return queryOptions({
    queryKey: [...MEMORY_QUERY_KEY, 'settings', projectId] as const,
    queryFn: ({ signal }) => fetchMemorySettings(projectId, signal),
  });
}

/**
 * An organization's memory ceiling.
 *
 * @param organizationId - Organization.
 * @returns Query options for `GET /api/organizations/:id/memory/policy`.
 */
export function memoryPolicyQuery(organizationId: string) {
  return queryOptions({
    queryKey: [...MEMORY_QUERY_KEY, 'policy', organizationId] as const,
    queryFn: ({ signal }) => fetchMemoryPolicy(organizationId, signal),
  });
}
