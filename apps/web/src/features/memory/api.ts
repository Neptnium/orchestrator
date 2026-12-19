import {
  MEMORY_ROUTE,
  MemoryEntrySchema,
  MemoryListSchema,
  OrganizationMemoryPolicySchema,
  organizationMemoryPolicyPath,
  projectMemoryPath,
  projectMemorySettingsPath,
  ProjectMemorySettingsSchema,
  type MemoryEntry,
  type MemoryEntryInput,
  type MemoryEntryPatch,
  type MemoryList,
  type MemoryListQuery,
  type OrganizationMemoryPolicy,
  type ProjectMemoryMode,
  type ProjectMemorySettings,
} from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

/*
 * The project memory routes of the REST API (docs/memory.md).
 */

/**
 * `GET /api/memory`: entries of the projects the caller may read as a member.
 *
 * @param query - Filters; absent ones are left out.
 * @param signal - Cancels the request.
 * @returns The entries, pending count and truncation flag.
 */
export function fetchMemory(query: MemoryListQuery, signal?: AbortSignal): Promise<MemoryList> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) search.set(key, String(value));
  const suffix = search.size === 0 ? '' : `?${search.toString()}`;
  return apiJson('GET', `${MEMORY_ROUTE}${suffix}`, MemoryListSchema, undefined, signal);
}

/**
 * `POST /api/projects/:id/memory`: adds a person's entry.
 *
 * @param projectId - Project.
 * @param input - Entry.
 * @returns The entry.
 */
export function createMemoryEntry(
  projectId: string,
  input: MemoryEntryInput,
): Promise<MemoryEntry> {
  return apiJson('POST', projectMemoryPath(projectId), MemoryEntrySchema, input);
}

/**
 * `PATCH /api/projects/:id/memory/:entryId`: edits, pins, accepts, archives or restores.
 *
 * @param entry - The entry, for its project and id.
 * @param patch - Change.
 * @returns The entry.
 */
export function updateMemoryEntry(
  entry: Pick<MemoryEntry, 'projectId' | 'id'>,
  patch: MemoryEntryPatch,
): Promise<MemoryEntry> {
  return apiJson('PATCH', projectMemoryPath(entry.projectId, entry.id), MemoryEntrySchema, patch);
}

/**
 * `DELETE /api/projects/:id/memory/:entryId`: deletes an entry or rejects a proposal.
 *
 * @param entry - The entry, for its project and id.
 * @returns Resolves once deleted.
 */
export function deleteMemoryEntry(entry: Pick<MemoryEntry, 'projectId' | 'id'>): Promise<void> {
  return apiVoid('DELETE', projectMemoryPath(entry.projectId, entry.id));
}

/**
 * `GET /api/projects/:id/memory/settings`.
 *
 * @param projectId - Project.
 * @param signal - Cancels the request.
 * @returns The setting, ceiling and effective mode.
 */
export function fetchMemorySettings(
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectMemorySettings> {
  return apiJson(
    'GET',
    projectMemorySettingsPath(projectId),
    ProjectMemorySettingsSchema,
    undefined,
    signal,
  );
}

/**
 * `PUT /api/projects/:id/memory/settings`.
 *
 * @param projectId - Project.
 * @param mode - New mode.
 * @returns The new settings.
 */
export function saveMemorySettings(
  projectId: string,
  mode: ProjectMemoryMode,
): Promise<ProjectMemorySettings> {
  return apiJson('PUT', projectMemorySettingsPath(projectId), ProjectMemorySettingsSchema, {
    mode,
  });
}

/**
 * `GET /api/organizations/:id/memory/policy`.
 *
 * @param organizationId - Organization.
 * @param signal - Cancels the request.
 * @returns The ceiling.
 */
export function fetchMemoryPolicy(
  organizationId: string,
  signal?: AbortSignal,
): Promise<OrganizationMemoryPolicy> {
  return apiJson(
    'GET',
    organizationMemoryPolicyPath(organizationId),
    OrganizationMemoryPolicySchema,
    undefined,
    signal,
  );
}

/**
 * `PUT /api/organizations/:id/memory/policy`.
 *
 * @param organizationId - Organization.
 * @param policy - New ceiling.
 * @returns The ceiling.
 */
export function saveMemoryPolicy(
  organizationId: string,
  policy: OrganizationMemoryPolicy,
): Promise<OrganizationMemoryPolicy> {
  return apiJson(
    'PUT',
    organizationMemoryPolicyPath(organizationId),
    OrganizationMemoryPolicySchema,
    policy,
  );
}
