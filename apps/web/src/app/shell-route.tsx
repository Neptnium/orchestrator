import { useQuery } from '@tanstack/react-query';
import { createRoute, useLocation } from '@tanstack/react-router';
import { useIsAdminPage } from '../features/admin-nav/admin-sections';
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
  // Admin pages keep the main sidebar (its Admin group); other settings pages get the settings nav.
  const admin = useIsAdminPage();
  const settings = useLocation({ select: ({ pathname }) => isSettingsPath(pathname) }) && !admin;
  useQuery({
    ...meQuery(),
    refetchInterval: (query) => (query.state.data?.currentOrganization == null ? false : 30_000),
  });
  return (
    <>
      <SettingsNavigationProvider>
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
