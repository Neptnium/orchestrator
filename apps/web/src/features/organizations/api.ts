import {
  CreatedInvitationSchema,
  CURRENT_ORGANIZATION_PATH,
  INVITATION_ACCEPT_PATH,
  INVITATION_PREVIEW_PATH,
  INVITATION_REGISTER_PATH,
  InvitationListSchema,
  InvitationPreviewSchema,
  MeSchema,
  OrganizationApiErrorSchema,
  OrganizationListSchema,
  OrganizationMemberListSchema,
  OrganizationMemberSchema,
  OrganizationSummarySchema,
  ORGANIZATIONS_API_PATH,
  organizationInvitationsPath,
  organizationLeavePath,
  organizationMembersPath,
  organizationPath,
  type CreateInvitationRequest,
  type CreateOrganizationRequest,
  type OrganizationRole,
  type UpdateOrganizationRequest,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid, errorMessage } from '../../lib/http';

/** Organization management endpoints and their validated responses. */
export const organizationsApi = {
  list: (signal?: AbortSignal) =>
    apiJson('GET', ORGANIZATIONS_API_PATH, OrganizationListSchema, undefined, signal),
  create: (body: CreateOrganizationRequest) =>
    apiJson('POST', ORGANIZATIONS_API_PATH, OrganizationSummarySchema, body),
  update: (id: string, body: UpdateOrganizationRequest) =>
    apiJson('PATCH', organizationPath(id), OrganizationSummarySchema, body),
  delete: (id: string) => apiVoid('DELETE', organizationPath(id)),
  select: (organizationId: string) =>
    apiJson('PUT', CURRENT_ORGANIZATION_PATH, MeSchema, { organizationId }),
  members: (id: string, signal?: AbortSignal) =>
    apiJson('GET', organizationMembersPath(id), OrganizationMemberListSchema, undefined, signal),
  changeRole: (id: string, userId: string, role: OrganizationRole) =>
    apiJson('PATCH', organizationMembersPath(id, userId), OrganizationMemberSchema, { role }),
  removeMember: (id: string, userId: string) =>
    apiVoid('DELETE', organizationMembersPath(id, userId)),
  leave: (id: string) => apiVoid('POST', organizationLeavePath(id)),
  invitations: (id: string, signal?: AbortSignal) =>
    apiJson('GET', organizationInvitationsPath(id), InvitationListSchema, undefined, signal),
  invite: (id: string, body: CreateInvitationRequest) =>
    apiJson('POST', organizationInvitationsPath(id), CreatedInvitationSchema, body),
  revoke: (id: string, invitationId: string) =>
    apiVoid('DELETE', organizationInvitationsPath(id, invitationId)),
  preview: (token: string, signal?: AbortSignal) =>
    apiJson('POST', INVITATION_PREVIEW_PATH, InvitationPreviewSchema, { token }, signal),
  accept: (token: string) => apiJson('POST', INVITATION_ACCEPT_PATH, MeSchema, { token }),
  register: (token: string, password: string) =>
    apiJson('POST', INVITATION_REGISTER_PATH, MeSchema, { token, password }),
};

/**
 * Extracts a typed organization error if the server provided one.
 *
 * @param error - Error thrown by the API client.
 * @returns The decoded server error, or null.
 */
export function organizationError(error: unknown) {
  const result = OrganizationApiErrorSchema.safeParse(
    error instanceof ApiRequestError ? error.body : null,
  );
  return result.success ? result.data : null;
}

/**
 * Explains organization and invitation failures in terms of the next action.
 *
 * @param error - Error thrown by the API client.
 * @returns The message to display.
 */
export function organizationErrorText(error: unknown): string {
  const detail = organizationError(error);
  switch (detail?.code) {
    case 'last_owner':
      return 'Assign another owner first. Every organization must have at least one owner.';
    case 'organization_not_empty':
      return 'Delete all projects in this organization before deleting it.';
    case 'slug_taken':
      return 'That organization address is already in use.';
    case 'role_required':
      return detail.requiredRole
        ? `This action requires the ${detail.requiredRole} role or higher.`
        : 'Your organization role does not allow this action.';
    case 'instance_admin_required':
      return 'This action requires an instance administrator.';
    case 'not_found':
      return 'This organization or member is no longer available.';
    case 'invitation_not_found':
      return 'This invitation link is invalid. Ask an organization administrator for a new one.';
    case 'invitation_expired':
      return 'This invitation has expired. Ask an organization administrator for a new link.';
    case 'invitation_revoked':
      return 'This invitation was revoked. Ask an organization administrator for a new link.';
    case 'invitation_used':
      return 'This invitation has already been used.';
    case 'invitation_email_mismatch':
      return 'This invitation is for a different email. Sign in with the invited account.';
    case 'already_member':
      return 'The invited account is already a member of this organization.';
    case 'account_exists':
      return 'This email already has an account. Sign in to accept the invitation.';
    case 'limit_reached':
      return 'The pending invitation limit has been reached. Revoke a pending invitation first.';
    default:
      return error instanceof ApiRequestError && error.status === 429
        ? 'Too many attempts. Wait a few minutes and try again.'
        : errorMessage(error);
  }
}
