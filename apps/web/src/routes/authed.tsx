import { APP_DISPLAY_NAME } from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createRoute, Link, Outlet, redirect, useNavigate } from '@tanstack/react-router';
import { Button } from '../components/Button';
import { logout } from '../lib/api';
import { isUnauthorized } from '../lib/http';
import { meQuery } from '../lib/queries';
import { rootRoute } from './root';

/**
 * Header shown on every authenticated page: app name, user, logout.
 *
 * @returns The header.
 */
function AppHeader() {
  const { data: me } = useQuery(meQuery());
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const mutation = useMutation({
    mutationFn: logout,
    onSettled: async () => {
      queryClient.clear();
      await navigate({ to: '/login', replace: true });
    },
  });
  return (
    <header className="border-b border-zinc-200 bg-white pt-[env(safe-area-inset-top)] dark:border-zinc-800 dark:bg-zinc-950">
      <div className="mx-auto flex max-w-4xl items-center gap-3 px-4 py-1">
        <Link
          to="/"
          className="rounded py-2 font-semibold focus-visible:outline-2 focus-visible:outline-sky-500"
        >
          {APP_DISPLAY_NAME}
        </Link>
        <span className="ml-auto truncate text-sm text-zinc-500 dark:text-zinc-400">
          {me?.email}
        </span>
        <Button
          variant="ghost"
          onClick={() => {
            mutation.mutate();
          }}
          disabled={mutation.isPending}
        >
          Log out
        </Button>
      </div>
    </header>
  );
}

/**
 * Layout of authenticated pages.
 *
 * @returns The layout.
 */
function AuthedLayout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <AppHeader />
      <Outlet />
    </div>
  );
}

/**
 * Pathless layout route: checks `GET /api/auth/me` before rendering its
 * children and redirects to `/login` on 401.
 */
export const authedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'authed',
  beforeLoad: async ({ context, location }) => {
    try {
      await context.queryClient.query(meQuery());
    } catch (error) {
      if (isUnauthorized(error)) {
        redirect({ to: '/login', search: { redirect: location.href }, throw: true });
      }
      throw error;
    }
  },
  component: AuthedLayout,
});
