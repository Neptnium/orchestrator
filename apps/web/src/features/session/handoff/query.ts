import { queryOptions } from '@tanstack/react-query';
import { sessionHandoffApi } from '../api';

/**
 * Cache key of the invitation for this session.
 * @param sessionId - Session receiving a handoff.
 * @returns Key shared between the page and sender's dialog.
 */
export function handoffKey(sessionId: string) {
  return ['session-handoff-request', sessionId] as const;
}

/**
 * Reads runner readiness and invitation state while the session is visible.
 * @param sessionId - Session receiving a handoff.
 * @returns Query options for an active session.
 */
export function handoffQuery(sessionId: string) {
  return queryOptions({
    queryKey: handoffKey(sessionId),
    queryFn: () => sessionHandoffApi.request(sessionId),
    refetchInterval: (query) => (query.state.data == null ? 10_000 : 1_500),
    retry: false,
  });
}
