import type { FeatureRegistration } from '../../app/registration';
import { AgentAccountsLink } from './AgentAccountsLink';
import { agentAccountsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    agentAccounts: typeof agentAccountsRoute;
  }
}

export default {
  shellRoutes: [{ route: agentAccountsRoute, order: 89 }],
  sidebarFooter: [{ id: 'agent-accounts', Component: AgentAccountsLink, order: 15 }],
} satisfies FeatureRegistration;
