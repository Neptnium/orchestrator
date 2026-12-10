import type { AgentDriverId } from '@app/protocol';
import type { AgentDriver } from './agent-driver.js';
import { FakeAgentDriver } from './fake-agent-driver.js';

/** Options shared by every driver, taken from the runner configuration. */
export interface DriverOptions {
  /** Delay multiplier of the fake driver (`ORCH_FAKE_SPEED`). */
  fakeSpeed: number;
}

/**
 * Builds the driver for an id. Injectable in the runner so tests can supply
 * drivers that fail on purpose.
 */
export type DriverFactory = (id: AgentDriverId, options: DriverOptions) => AgentDriver;

/**
 * Thrown by {@link createDriver} for a driver id the protocol knows but this
 * runner build does not implement yet.
 *
 * @remarks
 * The runner reports it as a fatal `agent.error` with code
 * `driver_unavailable`, so the UI can tell it apart from a crash.
 */
export class DriverUnavailableError extends Error {
  /**
   * Creates the error.
   *
   * @param driverId - The requested driver.
   */
  constructor(readonly driverId: AgentDriverId) {
    super(`Agent driver "${driverId}" is not available in this runner yet`);
    this.name = 'DriverUnavailableError';
  }
}

/**
 * Returns the driver for a session's `driver` field.
 *
 * @remarks
 * `claude-code` (ACP) and `codex` (`codex app-server`) are planned for M8.
 *
 * @param id - Driver id from the `session.attach` command.
 * @param options - Driver options.
 * @returns The driver.
 * @throws {@link DriverUnavailableError} for drivers not implemented yet.
 */
export function createDriver(id: AgentDriverId, options: DriverOptions): AgentDriver {
  switch (id) {
    case 'fake':
      return new FakeAgentDriver(options.fakeSpeed);
    case 'claude-code':
    case 'codex':
      throw new DriverUnavailableError(id);
  }
}
