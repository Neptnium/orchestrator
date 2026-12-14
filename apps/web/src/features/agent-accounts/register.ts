import type { FeatureRegistration } from '../../app/registration';
import { agentAccountsRoute } from './routes';

declare module '../../app/registration' {
  interface ShellFeatureRoutes {
    agentAccounts: typeof agentAccountsRoute;
  }
}

export default {
  shellRoutes: [{ route: agentAccountsRoute, order: 89 }],
} satisfies FeatureRegistration;
