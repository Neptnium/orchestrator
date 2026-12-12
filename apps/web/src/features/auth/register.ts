import type { FeatureRegistration } from '../../app/registration';
import { AccountFooter } from './AccountFooter';
import { loginRoute } from './login-route';
import { setupRoute } from './setup-route';

declare module '../../app/registration' {
  interface PublicFeatureRoutes {
    auth: typeof loginRoute | typeof setupRoute;
  }
}

export default {
  publicRoutes: [
    { route: loginRoute, order: 10 },
    { route: setupRoute, order: 15 },
  ],
  sidebarFooter: [{ id: 'account', Component: AccountFooter, order: 10 }],
} satisfies FeatureRegistration;
