import { AGENT_ACCOUNTS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { AgentAccountsPage } from './AgentAccountsPage';

/**
 * `/settings/agent-accounts` (`AGENT_ACCOUNTS_SETTINGS_PAGE_PATH`): the
 * logged-in user's agent accounts.
 */
export const agentAccountsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  component: AgentAccountsPage,
});
