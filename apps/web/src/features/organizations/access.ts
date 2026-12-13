import {
  accessDenial,
  AUTHORIZATION_MATRIX,
  type AuthorizationAction,
  type AuthorizationActor,
  type Me,
  type OrganizationRole,
} from '@app/protocol';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { authKeys, meQuery } from '../auth/queries';
import { organizationsApi } from './api';

/** Cache prefix for organization lists and settings. */
export const organizationKeys = {
  all: ['organizations'] as const,
  list: ['organizations', 'mine'] as const,
  secrets: (id: string) => ['organizations', id, 'secrets'] as const,
  members: (id: string) => ['organizations', id, 'members'] as const,
  invitations: (id: string) => ['organizations', id, 'invitations'] as const,
};

/**
 * The signed-in account's memberships, refreshed to pick up role changes in other clients.
 *
 * @param enabled - Whether organization routes are supported and needed.
 * @returns The memberships query options.
 */
export function organizationsQuery(enabled = true) {
  return queryOptions({
    queryKey: organizationKeys.list,
    queryFn: ({ signal }) => organizationsApi.list(signal),
    enabled,
    staleTime: 15_000,
    refetchInterval: 30_000,
  });
}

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
 * Reads the current organization of this tab from the signed-in account cache.
 *
 * @returns The organization, null for no selection, or undefined for legacy servers.
 */
export function useCurrentOrganization() {
  const { data: me } = useQuery(meQuery());
  return me?.currentOrganization;
}

/**
 * Resolves access for an explicit resource organization or for the selected organization.
 * A missing organization on a legacy project or a personal session keeps its existing behavior.
 *
 * @param organizationId - Resource organization, null for personal resources, undefined for the current organization.
 * @returns A permission check returning a refusal reason or null.
 */
export function useOrganizationAccess(organizationId: string | null | undefined) {
  const { data: me } = useQuery(meQuery());
  const current = me?.currentOrganization;
  const id = organizationId === undefined ? current?.id : organizationId;
  const mine = useQuery(organizationsQuery(id != null && current !== undefined));
  const membership = mine.data?.find((org) => org.id === id);
  const role = mine.data === undefined && current?.id === id ? current?.role : membership?.role;
  const actor = organizationActor(me, role ?? null);
  const legacy = current === undefined && organizationId === undefined;
  return (action: AuthorizationAction): string | null => {
    if (AUTHORIZATION_MATRIX[action].scope !== 'instance' && (legacy || organizationId === null)) {
      return null;
    }
    return actionReason(actor, action);
  };
}

/**
 * Refreshes the account's fallback organization after leaving or deleting the selected one.
 *
 * @returns The callback to run with the departed organization ID.
 */
export function useAfterOrganizationExit() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return async (organizationId: string) => {
    await queryClient.cancelQueries({ queryKey: authKeys.me });
    queryClient.setQueryData(authKeys.me, (me: Me | undefined) =>
      me?.currentOrganization?.id === organizationId ? { ...me, currentOrganization: null } : me,
    );
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: authKeys.me }),
      queryClient.invalidateQueries({ queryKey: organizationKeys.all }),
    ]);
    await navigate({ to: '/', replace: true });
  };
}
