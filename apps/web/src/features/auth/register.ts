import type { FeatureRegistration } from '../../app/registration';
import { AccountFooter } from './AccountFooter';
import { loginRoute } from './login-route';

declare module '../../app/registration' {
  interface PublicFeatureRoutes {
    auth: typeof loginRoute;
  }
}

export default {
  publicRoutes: [{ route: loginRoute, order: 10 }],
  sidebarFooter: [{ id: 'account', Component: AccountFooter, order: 10 }],
} satisfies FeatureRegistration;
