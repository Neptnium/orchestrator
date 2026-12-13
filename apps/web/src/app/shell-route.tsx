import { useQuery } from '@tanstack/react-query';
import { createRoute } from '@tanstack/react-router';
import { meQuery } from '../features/auth/queries';
import { requireLogin } from '../features/auth/require-login';
import { rootRoute } from '../routes/root';
import { AppShell } from '../shell/AppShell';
import { useShellExtensions } from '../shell/extensions';

/**
 * Layout of the signed-in pages: the screen shell, plus the dialogs any
 * entry point opens, mounted once here so they outlive the buttons that open
 * them when the layout changes.
 *
 * @returns The layout.
 */
function SignedInLayout() {
  const { dialogs } = useShellExtensions();
  useQuery({
    ...meQuery(),
    refetchInterval: (query) => (query.state.data?.currentOrganization == null ? false : 30_000),
  });
  return (
    <>
      <AppShell />
      {dialogs?.map(({ id, Component }) => (
        <Component key={id} />
      ))}
    </>
  );
}

/**
 * Pathless layout route of every signed-in page: checks the login, then
 * renders the screen shell around the matched page. Pages register as its
 * children from their `register.ts` modules (`shellRoutes`).
 */
export const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'shell',
  beforeLoad: requireLogin,
  component: SignedInLayout,
});
