import type { QueryClient } from '@tanstack/react-query';
import { redirect, type ParsedLocation } from '@tanstack/react-router';
import { isUnauthorized } from '../../lib/http';
import { meQuery } from './queries';

/** What {@link requireLogin} reads from a route's `beforeLoad` arguments. */
export interface RequireLoginArgs {
  /** Router context, with the app's query client. */
  context: { queryClient: QueryClient };
  /** Location being loaded, to come back to after login. */
  location: ParsedLocation;
}

/**
 * `beforeLoad` guard of the pages that need a login: checks
 * `GET /api/auth/me` (cached) and redirects to the login page on 401, with
 * the current URL as `redirect`.
 *
 * @param args - Router context and location.
 * @returns Resolves when logged in.
 * @throws A router redirect to the login page on 401, or the API error otherwise.
 */
export async function requireLogin({ context, location }: RequireLoginArgs): Promise<void> {
  try {
    await context.queryClient.query(meQuery());
  } catch (error) {
    if (isUnauthorized(error)) {
      redirect({ to: '/login', search: { redirect: location.href }, throw: true });
    }
    throw error;
  }
}
