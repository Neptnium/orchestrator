import type { FeatureRegistration } from '../../app/registration';
import { boardRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    board: typeof boardRoute;
  }
}

export default {
  shellRoutes: [{ route: boardRoute, order: 50 }],
} satisfies FeatureRegistration;
