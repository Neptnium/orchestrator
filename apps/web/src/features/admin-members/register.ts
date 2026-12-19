import type { FeatureRegistration } from '../../app/registration';
import { memberDetailRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    adminMembers: typeof memberDetailRoute;
  }
}

export default {
  shellRoutes: [{ route: memberDetailRoute, order: 79 }],
} satisfies FeatureRegistration;
