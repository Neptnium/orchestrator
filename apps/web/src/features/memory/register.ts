import type { FeatureRegistration } from '../../app/registration';
import { memoryRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    memory: typeof memoryRoute;
  }
}

export default {
  shellRoutes: [{ route: memoryRoute, order: 92 }],
} satisfies FeatureRegistration;
