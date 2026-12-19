import { useQuery } from '@tanstack/react-query';
import { createRoute, useLocation } from '@tanstack/react-router';
import { isAdminPath, useAdminSections } from '../features/admin-nav/admin-sections';
import { meQuery } from '../features/auth/queries';
import { requireLogin } from '../features/auth/require-login';
import { isSettingsPath } from '../features/instance-settings/paths';
import { SettingsNav } from '../features/instance-settings/SettingsNav';
import { SettingsNavigationProvider } from '../features/instance-settings/settings-navigation';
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
  // The settings screen: settings pages except the Admin pages, which keep the
  // main sidebar (its Admin group). Shared by the chrome and the settings
  // search and Back state, so both draw the same boundary.
  const adminSections = useAdminSections();
  const isSettingsScreen = (pathname: string) =>
    isSettingsPath(pathname) && !isAdminPath(adminSections, pathname);
  const settings = isSettingsScreen(useLocation({ select: ({ pathname }) => pathname }));
  useQuery({
    ...meQuery(),
    refetchInterval: (query) => (query.state.data?.currentOrganization == null ? false : 30_000),
  });
  return (
    <>
      <SettingsNavigationProvider isSettingsScreen={isSettingsScreen}>
        <AppShell navigation={settings ? <SettingsNav /> : undefined} />
      </SettingsNavigationProvider>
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
