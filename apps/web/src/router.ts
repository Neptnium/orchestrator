import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { createRouter } from '@tanstack/react-router';
import { ApiRequestError, isUnauthorized } from './lib/http';
import { authedRoute } from './routes/authed';
import { devUiRoute } from './routes/dev-ui';
import { loginRoute } from './routes/login';
import { rootRoute } from './routes/root';
import { sessionListRoute } from './routes/session-list';
import { sessionViewRoute } from './routes/session-view';

/** Code-based route tree (no file-based codegen). */
const routeTree = rootRoute.addChildren([
  loginRoute,
  authedRoute.addChildren([sessionListRoute, sessionViewRoute]),
  devUiRoute,
]);

/**
 * Sends the user to the login page when the session cookie expired, keeping
 * the current page to come back to.
 *
 * @param error - Error of any failed query or mutation.
 */
function onApiError(error: unknown): void {
  if (!isUnauthorized(error)) return;
  const { pathname, href } = router.state.location;
  if (pathname === '/login') return;
  queryClient.clear();
  void router.navigate({ to: '/login', search: { redirect: href }, replace: true });
}

/**
 * Retries failed queries twice, except client errors (4xx) which will not
 * change by retrying.
 *
 * @param failureCount - Failures so far.
 * @param error - Last error.
 * @returns True to retry.
 */
function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 2;
}

/** The app's query client. */
export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onApiError }),
  mutationCache: new MutationCache({ onError: onApiError }),
  defaultOptions: { queries: { retry: shouldRetry } },
});

/** The app's router. */
export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  scrollRestoration: true,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
