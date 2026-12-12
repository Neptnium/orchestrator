import type { QueryClient } from '@tanstack/react-query';
import { createRoute, redirect } from '@tanstack/react-router';
import { rootRoute } from '../../routes/root';
import { setupQuery } from './queries';
import { SetupPage } from './SetupPage';

/** What the setup guards read from a route's `beforeLoad` arguments. */
export interface SetupGuardArgs {
  /** Router context, with the app's query client. */
  context: { queryClient: QueryClient };
}

/**
 * Asks the server whether it still needs its first admin.
 *
 * @param queryClient - The app's query client.
 * @returns The answer, or null when it cannot be read (offline, or a
 *   server without the setup route).
 */
async function isSetupNeeded(queryClient: QueryClient): Promise<boolean | null> {
  try {
    return (await queryClient.query(setupQuery())).needed;
  } catch {
    return null;
  }
}

/**
 * `beforeLoad` of the login page: opens the setup page instead while no
 * account exists. Every way to the login page (the login guard, the global
 * 401 handler, logout) passes here. When the status cannot be read, the
 * login page opens as before.
 *
 * @param args - Router context.
 * @returns Resolves when the login page may open.
 * @throws A router redirect to the setup page while setup is needed.
 */
export async function redirectToSetupWhenNeeded({ context }: SetupGuardArgs): Promise<void> {
  if ((await isSetupNeeded(context.queryClient)) === true) {
    redirect({ to: '/setup', replace: true, throw: true });
  }
}

/**
 * `/setup`: the first-run setup page, outside the shell. Only while no
 * account exists; otherwise (or when the status cannot be read) it sends
 * to the login page.
 */
export const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup',
  beforeLoad: async ({ context }) => {
    if ((await isSetupNeeded(context.queryClient)) !== true) {
      redirect({ to: '/login', replace: true, throw: true });
    }
  },
  component: SetupPage,
});
