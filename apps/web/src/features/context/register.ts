import type { FeatureRegistration } from '../../app/registration';
import { contextRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    context: typeof contextRoute;
  }
}

export default {
  shellRoutes: [{ route: contextRoute, order: 93 }],
} satisfies FeatureRegistration;
