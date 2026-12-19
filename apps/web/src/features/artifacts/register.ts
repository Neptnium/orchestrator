import type { FeatureRegistration } from '../../app/registration';
import { catalogRoute } from './route';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    artifactCatalog: typeof catalogRoute;
  }
}

export default {
  shellRoutes: [{ route: catalogRoute, order: 81 }],
} satisfies FeatureRegistration;
