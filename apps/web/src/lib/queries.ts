import { queryOptions } from '@tanstack/react-query';
import { fetchDrivers, fetchMe, fetchSession, fetchSessions } from './api';

/** Interval of the session list refresh, in milliseconds. */
const SESSION_LIST_REFRESH_MS = 5000;

/** Query keys, in one place so cache updates and invalidations agree. */
export const queryKeys = {
  me: ['me'] as const,
  drivers: ['drivers'] as const,
  sessions: ['sessions'] as const,
  session: (sessionId: string) => ['session', sessionId] as const,
};

/**
 * Query of the logged-in user. Never stale: login and logout update it.
 *
 * @returns Query options for `GET /api/auth/me`.
 */
export function meQuery() {
  return queryOptions({ queryKey: queryKeys.me, queryFn: fetchMe, staleTime: Infinity });
}

/**
 * Query of the session list, refreshed every few seconds and on focus.
 *
 * @returns Query options for `GET /api/sessions`.
 */
export function sessionsQuery() {
  return queryOptions({
    queryKey: queryKeys.sessions,
    queryFn: fetchSessions,
    refetchInterval: SESSION_LIST_REFRESH_MS,
    refetchOnWindowFocus: true,
  });
}

/**
 * Query of one session. The SSE stream keeps it current with `status` frames.
 *
 * @param sessionId - Session id.
 * @returns Query options for `GET /api/sessions/:id`.
 */
export function sessionQuery(sessionId: string) {
  return queryOptions({
    queryKey: queryKeys.session(sessionId),
    queryFn: () => fetchSession(sessionId),
  });
}

/**
 * Query of the available agent drivers (changes only with server config).
 *
 * @returns Query options for `GET /api/drivers`.
 */
export function driversQuery() {
  return queryOptions({ queryKey: queryKeys.drivers, queryFn: fetchDrivers, staleTime: 60_000 });
}
