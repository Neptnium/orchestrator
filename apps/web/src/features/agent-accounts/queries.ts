import { isFinishedAgentLogin } from '@app/protocol';
import { queryOptions } from '@tanstack/react-query';
import { fetchAgentAccounts, fetchAgentLogin } from './api';

/** How often a running sign-in is read again, in milliseconds. */
export const AGENT_LOGIN_POLL_MS = 1000;

/** Query keys of the agent accounts feature. */
export const agentAccountsKeys = {
  all: ['agent-accounts'] as const,
  list: ['agent-accounts', 'list'] as const,
  login: (id: string) => ['agent-accounts', 'login', id] as const,
};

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
