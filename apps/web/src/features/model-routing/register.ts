import { AGENTS_SETTINGS_PAGE_PATH, MODEL_ROUTING_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { AgentsAndModelsPage } from './AgentsAndModelsPage';
import { ModelRoutingPage } from './ModelRoutingPage';

const modelRoutingRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: MODEL_ROUTING_SETTINGS_PAGE_PATH,
  component: ModelRoutingPage,
});

const agentsSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: AGENTS_SETTINGS_PAGE_PATH,
  component: AgentsAndModelsPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    modelRouting: typeof modelRoutingRoute;
    agentsSettings: typeof agentsSettingsRoute;
  }
}

export default {
  shellRoutes: [
    { route: modelRoutingRoute, order: 91 },
    { route: agentsSettingsRoute, order: 91 },
  ],
} satisfies FeatureRegistration;
