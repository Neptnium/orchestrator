import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, Link, Outlet } from '@tanstack/react-router';
import { errorMessage } from '../lib/http';

/** Context available to every route's `beforeLoad` and loaders. */
export interface RouterContext {
  /** The app's query client, to prefetch or check data before rendering. */
  queryClient: QueryClient;
}

/**
 * Page shown for an unknown URL.
 *
 * @returns The page.
 */
function NotFoundPage() {
  return (
    <main className="mx-auto max-w-xl p-6">
      <h1 className="text-lg font-semibold">Page not found</h1>
      <Link to="/" className="mt-4 inline-block underline">
        Back to sessions
      </Link>
    </main>
  );
}

/**
 * Page shown when a route throws.
 *
 * @param props - Router error props.
 * @returns The page.
 */
function ErrorPage({ error }: { error: unknown }) {
  return (
    <main className="mx-auto max-w-xl p-6" role="alert">
      <h1 className="text-lg font-semibold">Something went wrong</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{errorMessage(error)}</p>
      <a href="/" className="mt-4 inline-block underline">
        Reload
      </a>
    </main>
  );
}

/** Root route: renders the matched child, plus fallbacks for errors and unknown URLs. */
export const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
  notFoundComponent: NotFoundPage,
  errorComponent: ErrorPage,
});
