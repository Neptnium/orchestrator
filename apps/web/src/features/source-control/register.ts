import type { FeatureRegistration } from '../../app/registration';
import { sourceControlRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    sourceControl: typeof sourceControlRoute;
  }
}

export default {
  shellRoutes: [{ route: sourceControlRoute, order: 90 }],
} satisfies FeatureRegistration;
