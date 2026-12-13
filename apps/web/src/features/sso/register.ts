import type { FeatureRegistration } from '../../app/registration';
import { ssoSettingsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    sso: typeof ssoSettingsRoute;
  }
}

export default {
  shellRoutes: [{ route: ssoSettingsRoute, order: 91 }],
} satisfies FeatureRegistration;
