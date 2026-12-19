import { isAgentAuthError, type EventBody } from '@app/protocol';
import type { DriverEvent } from '../drivers/agent-driver.js';
import { refreshSharedAgentHome } from '../environment/agent-credential.js';

/**
 * Refreshes the agent process at the next turn after a reported credential failure.
 * A fresh process reads mounted credentials again and receives new environment credentials.
 */
export class DriverReattach {
  private needed = false;

  /**
   * Observes a driver event before it is written to the session log.
   * @param event - Event emitted by the active driver.
   */
  observe(event: EventBody | DriverEvent): void {
    if (
      event.type === 'agent.error' &&
      event.payload.turnId !== null &&
      !event.payload.fatal &&
      isAgentAuthError(event.payload.code ?? null)
    ) {
      this.needed = true;
    }
  }

  /**
   * Reloads a shared account's private credential copy before opening the replacement driver.
   * @param agentHome - CLI home used by the agent.
   */
  async beforeStart(agentHome: string | undefined): Promise<void> {
    if (this.needed) await refreshSharedAgentHome(agentHome);
  }

  /** Clears a pending refresh when an agent process has started successfully. */
  started(): void {
    this.needed = false;
  }

  /**
   * Reopens the agent only when a previous turn reported an authentication failure.
   * @param restart - Closes the previous driver, fetches credentials and starts the next process.
   */
  async beforeTurn(restart: () => Promise<boolean>): Promise<void> {
    if (this.needed && (await restart())) this.started();
  }
}
