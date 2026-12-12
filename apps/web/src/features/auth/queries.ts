import { queryOptions } from '@tanstack/react-query';
import { fetchMe } from './api';

/** Query keys of the auth feature. */
export const authKeys = {
  me: ['me'] as const,
};

/**
 * Query of the logged-in user. Never stale: login and logout update it.
 *
 * @returns Query options for `GET /api/auth/me`.
 */
export function meQuery() {
  return queryOptions({ queryKey: authKeys.me, queryFn: fetchMe, staleTime: Infinity });
}
