import { AGENT_DRIVER_IDS, type AgentDriverId, type DriverInfo } from '@app/protocol';
import type { AppConfig } from '../config/config.js';

/**
 * Tells which agent drivers sessions can use on this server, and why not.
 *
 * @remarks
 * The fallback catalog is empty until a runner reports its real models.
 *
 * `claude-code` needs a Claude subscription token in the server environment
 * (`CLAUDE_CODE_OAUTH_TOKEN`), passed to its sandboxes at creation. `codex`
 * needs no server-side credential: the user logs in from inside the sandbox
 * (device code flow, see docs/real-agents.md). Both need the agents image.
 *
 * @param config - Server configuration.
 * @returns One entry per known driver.
 */
export function driverAvailability(config: AppConfig): DriverInfo[] {
  return AGENT_DRIVER_IDS.map((id) => {
    if (id === 'claude-code' && config.agentCredentials.claudeCodeOauthToken === null) {
      return {
        id,
        available: false,
        reason: 'CLAUDE_CODE_OAUTH_TOKEN is not configured on the server',
        models: [],
        modelsSource: 'static',
      };
    }
    return { id, available: true, reason: null, models: [], modelsSource: 'static' };
  });
}

/**
 * Selects the sandbox image provisioned for a driver.
 * @param config - Server configuration.
 * @param driver - Driver of the new session.
 * @returns The configured image reference.
 */
export function sandboxImageForDriver(config: AppConfig, driver: AgentDriverId): string {
  return driver === 'fake' ? config.sandbox.image : config.sandbox.agentsImage;
}
