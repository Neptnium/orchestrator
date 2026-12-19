import type { FeatureRegistration } from '../../app/registration';
import { publicationRoute } from './publication-route';
import { catalogRoute } from './route';

declare module '../../app/registration' {
  interface PublicFeatureRoutes {
    artifactPublication: typeof publicationRoute;
  }

  interface ShellFeatureRoutes {
    artifactCatalog: typeof catalogRoute;
  }
}

export default {
  shellRoutes: [{ route: catalogRoute, order: 81 }],
  publicRoutes: [{ route: publicationRoute, order: 85 }],
} satisfies FeatureRegistration;
