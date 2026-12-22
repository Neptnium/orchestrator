import type { FeatureRegistration } from '../../app/registration';
import { signInSettingsRoute, ssoSettingsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    sso: typeof ssoSettingsRoute;
    signInSettings: typeof signInSettingsRoute;
  }
}

export default {
  shellRoutes: [
    { route: ssoSettingsRoute, order: 91 },
    { route: signInSettingsRoute, order: 91 },
  ],
} satisfies FeatureRegistration;
