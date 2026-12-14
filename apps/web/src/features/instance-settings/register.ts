import { AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { AccountPage } from './AccountPage';
import { AgentInstructionsPage } from './AgentInstructionsPage';
import { ACCOUNT_SETTINGS_PATH } from './paths';

const accountSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ACCOUNT_SETTINGS_PATH,
  component: AccountPage,
});

const agentInstructionsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH,
  component: AgentInstructionsPage,
});

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    accountSettings: typeof accountSettingsRoute;
    agentInstructions: typeof agentInstructionsRoute;
  }
}

export default {
  shellRoutes: [
    { route: accountSettingsRoute, order: 89 },
    { route: agentInstructionsRoute, order: 90 },
  ],
} satisfies FeatureRegistration;
