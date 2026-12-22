import { NETWORK_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { NetworkSettingsPage } from './NetworkSettingsPage';

const networkSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: NETWORK_SETTINGS_PAGE_PATH,
  component: NetworkSettingsPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    networkSettings: typeof networkSettingsRoute;
  }
}

export default {
  shellRoutes: [{ route: networkSettingsRoute, order: 91 }],
} satisfies FeatureRegistration;
