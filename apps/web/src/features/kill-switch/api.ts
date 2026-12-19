import {
  KillSwitchImpactSchema,
  KillSwitchStateSchema,
  killSwitchImpactPath,
  killSwitchPath,
  type CurrentOrganization,
  type EngageKillSwitchRequest,
  type KillSwitchState,
} from '@app/protocol';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiJson } from '../../lib/http';
import { meQuery } from '../auth/queries';
import { useOrganizationAccess } from '../organizations/access';

/** How often members reread the switch, so the banner reaches everyone without a reload. */
export const KILL_SWITCH_POLL_MS = 15_000;

/** Kill switch endpoints and their validated responses. */
export const killSwitchApi = {
  state: (organizationId: string, signal?: AbortSignal) =>
    apiJson('GET', killSwitchPath(organizationId), KillSwitchStateSchema, undefined, signal),
  impact: (organizationId: string, signal?: AbortSignal) =>
    apiJson('GET', killSwitchImpactPath(organizationId), KillSwitchImpactSchema, undefined, signal),
  engage: (organizationId: string, body: EngageKillSwitchRequest) =>
    apiJson('POST', killSwitchPath(organizationId), KillSwitchStateSchema, body),
  lift: (organizationId: string) =>
    apiJson('DELETE', killSwitchPath(organizationId), KillSwitchStateSchema),
};

/** Cache keys of the kill switch. */
export const killSwitchKeys = {
  state: (organizationId: string) => ['kill-switch', organizationId] as const,
  impact: (organizationId: string) => ['kill-switch', organizationId, 'impact'] as const,
};

/**
 * Query of an organization's kill switch, polled every {@link KILL_SWITCH_POLL_MS}
 * (every 3 s while the server is still stopping work).
 *
 * @param organizationId - Organization.
 * @returns The query options.
 */
export function killSwitchQuery(organizationId: string) {
  return queryOptions({
    queryKey: killSwitchKeys.state(organizationId),
    queryFn: ({ signal }) => killSwitchApi.state(organizationId, signal),
    refetchInterval: (query) => (query.state.data?.settling === true ? 3_000 : KILL_SWITCH_POLL_MS),
  });
}

/** What the kill switch controls need to know about the signed-in account. */
export interface KillSwitchContext {
  /** The current organization, or null outside any. */
  organization: CurrentOrganization | null;
  /** Its switch, once loaded. */
  state: KillSwitchState | undefined;
  /** Whether the account may engage and lift it (owner, admin or instance admin). */
  canManage: boolean;
  /** True when the switch could not be read (the button stays available to admins). */
  failed: boolean;
}

/**
 * The current organization's kill switch and whether the account manages it.
 *
 * @returns The organization, its switch and the account's right to change it.
 */
export function useKillSwitch(): KillSwitchContext {
  const { data: me } = useQuery(meQuery());
  const organization = me?.currentOrganization ?? null;
  const reason = useOrganizationAccess(organization?.id ?? null)('members.manage');
  const { data: state, isError } = useQuery({
    ...killSwitchQuery(organization?.id ?? ''),
    enabled: organization !== null,
  });
  return {
    organization,
    state,
    canManage: organization !== null && reason === null,
    failed: isError && state === undefined,
  };
}
