import { queryOptions } from '@tanstack/react-query';
import { fetchMe, fetchSetupStatus, fetchSsoLoginOptions } from './api';

/** Query keys of the auth feature. */
export const authKeys = {
  me: ['me'] as const,
  setup: ['setup'] as const,
  sso: ['sso', 'login'] as const,
};

/**
 * Query of the logged-in user. Never stale: login and logout update it.
 *
 * @returns Query options for `GET /api/auth/me`.
 */
export function meQuery() {
  return queryOptions({ queryKey: authKeys.me, queryFn: fetchMe, staleTime: Infinity });
}

/**
 * Query of the first-run setup status. Stale at once: the login page checks
 * it again every time it opens, since another browser may finish the setup.
 * Not retried, and fetched even offline (`networkMode: 'always'`; the
 * default `online` mode would pause it before its first fetch and the login
 * page's guard would wait forever): when it fails, the login page opens at
 * once (see `setup-route.tsx`).
 *
 * @returns Query options for `GET /api/setup`.
 */
export function setupQuery() {
  return queryOptions({
    queryKey: authKeys.setup,
    queryFn: fetchSetupStatus,
    retry: false,
    networkMode: 'always',
  });
}

/**
 * Query of the identity providers the login page offers. Read every time the
 * page opens (an admin may have added one), not retried, and fetched even
 * offline: when it fails (a server without single sign-on), the page shows
 * the password form alone.
 *
 * @returns Query options for `GET /api/auth/sso`.
 */
export function ssoLoginQuery() {
  return queryOptions({
    queryKey: authKeys.sso,
    queryFn: fetchSsoLoginOptions,
    staleTime: 0,
    retry: false,
    networkMode: 'always',
  });
}
