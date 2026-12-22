import { AGENTS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { AgentsAndModelsPage } from './AgentsAndModelsPage';

// The former model routing page, `/settings/model-routing`, redirects here
// (`instance-settings/redirects.ts`).
const agentsSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: AGENTS_SETTINGS_PAGE_PATH,
  component: AgentsAndModelsPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    agentsSettings: typeof agentsSettingsRoute;
  }
}

export default {
  shellRoutes: [{ route: agentsSettingsRoute, order: 91 }],
} satisfies FeatureRegistration;
