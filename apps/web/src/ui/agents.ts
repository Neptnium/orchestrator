import { AGENT_DRIVER_LABELS, type AgentDriverId } from '@app/protocol';

/** Who authored a message or runs a session: an agent driver, or the orchestrator agent. */
export type AgentKind = AgentDriverId | 'orchestrator';

/**
 * Label of the orchestrator agent role ("an orchestrator agent spawns worker
 * sessions"). A common noun naming a role, not the product name: the product
 * name comes from `APP_DISPLAY_NAME` (see `Wordmark`).
 */
export const ORCHESTRATOR_ROLE_LABEL = 'Orchestrator';

/** Display name of each agent kind: the protocol's driver labels, plus the orchestrator role. */
export const AGENT_LABELS: Record<AgentKind, string> = {
  ...AGENT_DRIVER_LABELS,
  orchestrator: ORCHESTRATOR_ROLE_LABEL,
};
