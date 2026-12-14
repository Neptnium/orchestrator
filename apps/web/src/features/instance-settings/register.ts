import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { AccountPage } from './AccountPage';
import { ACCOUNT_SETTINGS_PATH } from './paths';

const accountSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ACCOUNT_SETTINGS_PATH,
  component: AccountPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    accountSettings: typeof accountSettingsRoute;
  }
}

export default {
  shellRoutes: [{ route: accountSettingsRoute, order: 89 }],
} satisfies FeatureRegistration;
