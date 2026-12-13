import {
  accessDenial,
  AUTHORIZATION_MATRIX,
  type AuthorizationAction,
  type AuthorizationActor,
  type Me,
  type OrganizationRole,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { meQuery } from '../auth/queries';

/** Cache keys of organization settings. */
export const organizationKeys = {
  all: ['organizations'] as const,
  secrets: (id: string) => ['organizations', id, 'secrets'] as const,
  members: (id: string) => ['organizations', id, 'members'] as const,
  invitations: (id: string) => ['organizations', id, 'invitations'] as const,
};

/** Labels for the roles used in controls and permission explanations. */
export const roleLabels: Record<OrganizationRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
  viewer: 'Viewer',
};

/**
 * Returns the actor for a particular organization from the account and its current membership.
 *
 * @param me - Signed-in account, once loaded.
 * @param role - Membership role in the target organization.
 * @returns The actor evaluated by the protocol.
 */
export function organizationActor(
  me: Me | undefined,
  role: OrganizationRole | null,
): AuthorizationActor {
  return { role, instanceAdmin: me?.admin === true };
}

/**
 * Explains a denied action using the shared authorization matrix.
 *
 * @param actor - Account privilege and organization role.
 * @param action - Authorization rule to apply.
 * @returns The reason for refusal, or null when allowed.
 */
export function actionReason(
  actor: AuthorizationActor,
  action: AuthorizationAction,
): string | null {
  const denial = accessDenial(actor, action);
  if (denial === null) return null;
  if (denial === 'instance_admin_required') return 'An instance administrator is required.';
  const role = AUTHORIZATION_MATRIX[action].minimumRole;
  return role === null
    ? 'You do not have access.'
    : `${roleLabels[role]} access or higher is required.`;
}

/**
 * Reads the deployment organization from the signed-in account cache.
 *
 * @returns The organization when the server has supplied it.
 */
export function useCurrentOrganization() {
  const { data: me } = useQuery(meQuery());
  return me?.currentOrganization;
}

/**
 * Resolves access for an explicit resource organization or for the deployment organization.
 * A missing organization on a legacy project or a personal session keeps its existing behavior.
 *
 * @param organizationId - Resource organization, null for personal resources, undefined for the current organization.
 * @returns A permission check returning a refusal reason or null.
 */
export function useOrganizationAccess(organizationId: string | null | undefined) {
  const { data: me } = useQuery(meQuery());
  const current = me?.currentOrganization;
  const id = organizationId === undefined ? current?.id : organizationId;
  const actor = organizationActor(me, current?.id === id ? (current?.role ?? null) : null);
  const legacy = current === undefined && organizationId === undefined;
  return (action: AuthorizationAction): string | null => {
    if (AUTHORIZATION_MATRIX[action].scope !== 'instance' && (legacy || organizationId === null)) {
      return null;
    }
    return actionReason(actor, action);
  };
}
