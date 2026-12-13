import { ACCOUNT_DATA_SETTINGS_PATH, ORGANIZATION_DATA_SETTINGS_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { AccountDataPage, OrganizationDataPage } from './routes';

const account = createRoute({
  getParentRoute: () => shellRoute,
  path: ACCOUNT_DATA_SETTINGS_PATH,
  component: AccountDataPage,
});

const organization = createRoute({
  getParentRoute: () => shellRoute,
  path: ORGANIZATION_DATA_SETTINGS_PATH,
  component: OrganizationDataPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    dataSettings: typeof account | typeof organization;
  }
}

export default {
  shellRoutes: [
    { route: account, order: 73 },
    { route: organization, order: 74 },
  ],
} satisfies FeatureRegistration;
