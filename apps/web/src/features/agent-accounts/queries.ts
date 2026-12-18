import { isFinishedAgentLogin } from '@app/protocol';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { sessionKeys } from '../session/queries';
import { fetchAgentAccounts, fetchAgentLogin } from './api';

import { organizationAccountsApi } from './organization-api';
/** How often a running sign-in is read again, in milliseconds. */
export const AGENT_LOGIN_POLL_MS = 1000;

/** Query keys of the agent accounts feature. */
export const agentAccountsKeys = {
  all: ['agent-accounts'] as const,
  list: ['agent-accounts', 'list'] as const,
  login: (id: string) => ['agent-accounts', 'login', id] as const,
};

/**
 * Refreshes account lists and the driver availability derived from them.
 * @param client - The app query client.
 * @returns When active queries have been refreshed.
 */
export async function refreshAgentAccounts(client: QueryClient): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: agentAccountsKeys.all }),
    client.invalidateQueries({ queryKey: sessionKeys.drivers }),
  ]);
}

/**
 * Query of the user's agent accounts. Read again whenever the page opens.
 *
 * @returns Query options for `GET /api/agent-accounts`.
 */
export function agentAccountsQuery() {
  return queryOptions({
    queryKey: agentAccountsKeys.list,
    queryFn: ({ signal }) => fetchAgentAccounts(signal),
    staleTime: 0,
  });
}

/**
 * Query of one sign-in, read again every second until it ends.
 *
 * @param loginId - The sign-in.
 * @returns Query options for `GET /api/agent-accounts/logins/:id`.
 */
export function agentLoginQuery(loginId: string) {
  return queryOptions({
    queryKey: agentAccountsKeys.login(loginId),
    queryFn: ({ signal }) => fetchAgentLogin(loginId, signal),
    staleTime: 0,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status !== undefined && isFinishedAgentLogin(status) ? false : AGENT_LOGIN_POLL_MS;
    },
  });
}

/**
 * Account choices for an organization, scoped by the signed-in member on the server.
 * @param organizationId - Session's organization, if selected.
 * @returns The account options query.
 */
export function accountOptionsQuery(organizationId: string | null | undefined) {
  return queryOptions({
    queryKey: ['agent-accounts', 'options', organizationId],
    enabled: organizationId !== undefined,
    queryFn: async ({ signal }) =>
      organizationId == null
        ? {
            accounts: (await fetchAgentAccounts(signal)).accounts.map((account) => ({
              ...account,
              hint: null,
              source: 'personal' as const,
            })),
          }
        : organizationAccountsApi.options(organizationId, signal),
  });
}

/**
 * Organization-owned accounts visible to an administrator.
 * @param organizationId - Organization to manage.
 * @returns The management list query.
 */
export function organizationAccountsQuery(organizationId: string) {
  return queryOptions({
    queryKey: ['agent-accounts', 'organization', organizationId],
    queryFn: ({ signal }) => organizationAccountsApi.list(organizationId, signal),
  });
}

/**
 * Current policy on sharing credentials that run inside sandboxes.
 * @param organizationId - Organization in scope.
 * @returns The policy query.
 */
export function accountPolicyQuery(organizationId: string) {
  return queryOptions({
    queryKey: ['agent-accounts', 'policy', organizationId],
    queryFn: ({ signal }) => organizationAccountsApi.policy(organizationId, signal),
  });
}
