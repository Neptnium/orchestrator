import type { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, Link, Outlet } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { errorMessage, needsReloadAfterUpdate } from '../lib/http';
import { NewVersionNotice } from '../components/NewVersionNotice';
import { reloadForNewVersion, useNewVersionAvailable, useShellNoticeShown } from '../lib/web-build';
import { Button } from '../ui/Button';
import { Wordmark } from '../ui/Wordmark';

/** Context available to every route's `beforeLoad` and loaders. */
export interface RouterContext {
  /** The app's query client, to prefetch or check data before rendering. */
  queryClient: QueryClient;
}

/** Classes of the V2 page root: base styles, ground colour and its ambient light. */
const PAGE_CLASSES = 'v2 v2-page min-h-dvh bg-ambient';

/**
 * A centred message page (404, error) in the V2 look.
 *
 * @param props - Heading, body and action.
 * @returns The page.
 */
function MessagePage({
  title,
  children,
  role,
}: {
  title: string;
  children: ReactNode;
  role?: 'alert';
}) {
  return (
    <div className={PAGE_CLASSES}>
      <main
        role={role}
        className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center gap-5 px-6 text-center"
      >
        <Wordmark />
        <h1 className="m-0 text-title">{title}</h1>
        {children}
      </main>
    </div>
  );
}

/**
 * Page shown for an unknown URL.
 *
 * @returns The page.
 */
function NotFoundPage() {
  return (
    <MessagePage title="Page not found">
      <Link to="/">Back to sessions</Link>
    </MessagePage>
  );
}

/**
 * Page shown when a route throws.
 *
 * @param props - Router error props.
 * @returns The page.
 */
function ErrorPage({ error }: { error: unknown }) {
  if (needsReloadAfterUpdate(error)) {
    return (
      <MessagePage title="A new version is available." role="alert">
        <p className="m-0 text-ink-3">{errorMessage(error)}</p>
        <Button variant="secondary" icon="refresh" touchTarget onClick={reloadForNewVersion}>
          Reload
        </Button>
      </MessagePage>
    );
  }
  return (
    <MessagePage title="Something went wrong" role="alert">
      <p className="m-0 text-ink-3">{errorMessage(error)}</p>
      <a href="/">Reload</a>
    </MessagePage>
  );
}

/**
 * Root layout: every page renders inside a V2 page root. Outside the
 * signed-in shell (sign-in, invitations, public pages), the new version
 * notice is drawn here, above the page; the shell draws its own.
 *
 * @returns The layout.
 */
function RootLayout() {
  const available = useNewVersionAvailable();
  const inShell = useShellNoticeShown();
  return (
    <div className={PAGE_CLASSES}>
      {available && !inShell && <NewVersionNotice compact={false} className="m-3" />}
      <Outlet />
    </div>
  );
}

/** Root route: renders the matched child, plus fallbacks for errors and unknown URLs. */
export const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  notFoundComponent: NotFoundPage,
  errorComponent: ErrorPage,
});
