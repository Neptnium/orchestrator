import {
  DirectoryStatusSchema,
  MemberDetailSchema,
  organizationDirectoryStatusPath,
  organizationMembersPath,
  organizationTeamsPath,
  PolicySettingsSchema,
  RemoveMemberResultSchema,
  TeamListSchema,
} from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

/** Cache keys of the admin member pages. */
export const adminMemberKeys = {
  /**
   * One member's detail.
   *
   * @param organizationId - Organization.
   * @param userId - Member.
   * @returns The key.
   */
  detail: (organizationId: string, userId: string) =>
    ['organizations', organizationId, 'members', userId] as const,
  /**
   * The organization's directory status.
   *
   * @param organizationId - Organization.
   * @returns The key.
   */
  directory: (organizationId: string) => ['organizations', organizationId, 'directory'] as const,
  /**
   * The team directory, shared with the Teams page so a team edit refreshes both.
   *
   * @param organizationId - Organization.
   * @returns The key.
   */
  teams: (organizationId: string) => ['organization-teams', organizationId] as const,
  /**
   * The policy settings, shared with the pages that read the policy.
   *
   * @param organizationId - Organization.
   * @returns The key.
   */
  policies: (organizationId: string) => ['policies', organizationId] as const,
};

/** Member page requests and their validated answers. */
export const adminMembersApi = {
  detail: (organizationId: string, userId: string, signal?: AbortSignal) =>
    apiJson(
      'GET',
      organizationMembersPath(organizationId, userId),
      MemberDetailSchema,
      undefined,
      signal,
    ),
  directory: (organizationId: string, signal?: AbortSignal) =>
    apiJson(
      'GET',
      organizationDirectoryStatusPath(organizationId),
      DirectoryStatusSchema,
      undefined,
      signal,
    ),
  teams: (organizationId: string, signal?: AbortSignal) =>
    apiJson('GET', organizationTeamsPath(organizationId), TeamListSchema, undefined, signal),
  policies: (organizationId: string, signal?: AbortSignal) =>
    apiJson(
      'GET',
      `/api/organizations/${organizationId}/policies`,
      PolicySettingsSchema,
      undefined,
      signal,
    ),
  remove: (organizationId: string, userId: string) =>
    apiJson('DELETE', organizationMembersPath(organizationId, userId), RemoveMemberResultSchema),
  addToTeam: (organizationId: string, teamId: string, userId: string) =>
    apiVoid('PUT', `${organizationTeamsPath(organizationId)}/${teamId}/members/${userId}`),
  removeFromTeam: (organizationId: string, teamId: string, userId: string) =>
    apiVoid('DELETE', `${organizationTeamsPath(organizationId)}/${teamId}/members/${userId}`),
};
