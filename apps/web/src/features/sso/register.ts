import type { FeatureRegistration } from '../../app/registration';
import { signInSettingsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    signInSettings: typeof signInSettingsRoute;
  }
}

export default {
  shellRoutes: [{ route: signInSettingsRoute, order: 91 }],
} satisfies FeatureRegistration;
