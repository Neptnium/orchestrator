import { AGENT_INSTRUCTIONS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import type { FeatureRegistration } from '../../app/registration';
import { shellRoute } from '../../app/shell-route';
import { AccountPage } from './AccountPage';
import { AgentInstructionsPage } from './AgentInstructionsPage';
import { ACCOUNT_SETTINGS_PATH } from './paths';
import { settingsRedirectRoutes } from './redirects';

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
    settingsRedirects: (typeof settingsRedirectRoutes)[number];
  }
}

export default {
  shellRoutes: [
    { route: accountSettingsRoute, order: 89 },
    { route: agentInstructionsRoute, order: 90 },
    ...settingsRedirectRoutes.map((route) => ({ route, order: 92 })),
  ],
} satisfies FeatureRegistration;
