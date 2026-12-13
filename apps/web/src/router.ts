import { INVITATION_PAGE_PATH } from '@app/protocol';
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { createRouter, type RouterHistory } from '@tanstack/react-router';
import { publicRoutes, shellRoutes } from './app/registry';
import { shellRoute } from './app/shell-route';
import { ApiRequestError, isUnauthorized } from './lib/http';
import { devUiRoute } from './routes/dev-ui';
import { rootRoute } from './routes/root';

/** Code-based route tree (no file-based codegen); feature pages are discovered by `app/registry.ts`. */
export const routeTree = rootRoute.addChildren([
  ...publicRoutes,
  shellRoute.addChildren([...shellRoutes]),
  devUiRoute,
]);

/** Options of {@link createAppRouter}. */
export interface AppRouterOptions {
  /** History to use; the browser's by default (tests pass a memory history). */
  history?: RouterHistory;
  /** Restore the scroll position on navigation; true by default. */
  scrollRestoration?: boolean;
}

/**
 * Creates the app's router.
 *
 * @param queryClient - Query client, given to every route as context.
 * @param options - History and scroll restoration.
 * @returns The router.
 */
export function createAppRouter(queryClient: QueryClient, options: AppRouterOptions = {}) {
  return createRouter({
    routeTree,
    context: { queryClient },
    history: options.history,
    defaultPreload: 'intent',
    scrollRestoration: options.scrollRestoration ?? true,
  });
}

/** The app's router type. */
export type AppRouter = ReturnType<typeof createAppRouter>;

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

/**
 * Creates the app's query client. A 401 from any query or mutation means the
 * session cookie expired: the cache is cleared and the user is sent to the
 * login page, keeping the current page to come back to. Mutations run even
 * offline, so their error reports a lost connection at once.
 *
 * @param getRouter - Returns the router (created after the client).
 * @param retry - Whether failed queries are retried (tests turn it off); true by default.
 * @returns The query client.
 */
export function createAppQueryClient(getRouter: () => AppRouter, retry = true): QueryClient {
  const onApiError = (error: unknown): void => {
    if (!isUnauthorized(error)) return;
    const router = getRouter();
    const { pathname, href } = router.state.location;
    if (pathname === '/login' || pathname === INVITATION_PAGE_PATH) return;
    client.clear();
    void router.navigate({ to: '/login', search: { redirect: href }, replace: true });
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: onApiError }),
    mutationCache: new MutationCache({ onError: onApiError }),
    defaultOptions: {
      queries: { retry: retry ? shouldRetry : false },
      // Every mutation is something the user just did (log in, create, send,
      // answer, stop, delete): try it even offline, so a lost connection is
      // reported at once ("Cannot reach the server") instead of the mutation
      // waiting, paused and pending, behind a dialog that cannot close.
      mutations: { networkMode: 'always' },
    },
  });
  return client;
}

/** The app's query client. */
export const queryClient = createAppQueryClient(() => router);

/** The app's router. */
export const router = createAppRouter(queryClient);

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
