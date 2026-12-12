import type { FeatureRegistration } from '../../../app/registration';
import { devComposerRoute } from './dev-route';

declare module '../../../app/registration' {
  interface PublicFeatureRoutes {
    composer: typeof devComposerRoute;
  }
}

export default {
  publicRoutes: [{ route: devComposerRoute, order: 20 }],
} satisfies FeatureRegistration;
