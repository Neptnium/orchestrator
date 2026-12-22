import type { FeatureRegistration } from '../../app/registration';
import { sandboxSettingsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    sandboxSettings: typeof sandboxSettingsRoute;
  }
}

export default {
  shellRoutes: [{ route: sandboxSettingsRoute, order: 93 }],
} satisfies FeatureRegistration;
