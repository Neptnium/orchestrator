import { queryOptions } from '@tanstack/react-query';
import { fetchSsoOptions, fetchSsoProviders } from './api';

/** Query keys of the single sign-on settings. */
export const ssoKeys = {
  options: ['sso', 'options'] as const,
  providers: ['sso', 'providers'] as const,
};

/**
 * Query of the options of the single sign-on page (the server's origin for
 * callback URLs, whether secrets can be stored).
 *
 * @returns Query options for `GET /api/sso/options`.
 */
export function ssoOptionsQuery() {
  return queryOptions({
    queryKey: ssoKeys.options,
    queryFn: ({ signal }) => fetchSsoOptions(signal),
  });
}

/**
 * Query of the identity providers, read again whenever the page opens.
 *
 * @returns Query options for `GET /api/sso/providers`.
 */
export function ssoProvidersQuery() {
  return queryOptions({
    queryKey: ssoKeys.providers,
    queryFn: ({ signal }) => fetchSsoProviders(signal),
    staleTime: 0,
  });
}
