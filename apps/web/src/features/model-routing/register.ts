import { MODEL_ROUTING_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { ModelRoutingPage } from './ModelRoutingPage';

const modelRoutingRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: MODEL_ROUTING_SETTINGS_PAGE_PATH,
  component: ModelRoutingPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    modelRouting: typeof modelRoutingRoute;
  }
}

export default {
  shellRoutes: [{ route: modelRoutingRoute, order: 91 }],
} satisfies FeatureRegistration;
