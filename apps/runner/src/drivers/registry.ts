import type { AgentDriverId } from '@app/protocol';
import type { AgentDriver } from './agent-driver.js';
import { AiderDriver } from './aider-driver.js';
import { AcpDriver } from './acp-driver.js';
import { geminiAcp, openCodeAcp } from './acp-agents.js';
import { ClaudeCodeDriver } from './claude-code-driver.js';
import { CodexDriver } from './codex-driver.js';
import { FakeAgentDriver } from './fake-agent-driver.js';

/** Options shared by every driver, taken from the runner configuration. */
export interface DriverOptions {
  /** Delay multiplier of the fake driver (`ORCH_FAKE_SPEED`). */
  fakeSpeed: number;
  /** Runner data directory (the sandbox volume); Codex keeps its login there. */
  dataDir: string;
  /**
   * The agent account's credential volume, when the server mounted one: the
   * CLI's home instead of its default (`CLAUDE_CONFIG_DIR` for Claude Code,
   * `CODEX_HOME` for Codex).
   */
  agentHome?: string;
}

/**
 * Builds the driver for an id. Injectable in the runner so tests can supply
 * drivers that fail on purpose.
 */
export type DriverFactory = (id: AgentDriverId, options: DriverOptions) => AgentDriver;

/**
 * Returns the driver for a session's `driver` field.
 *
 * @remarks
 * `claude-code` (ACP) and `codex` (`codex app-server`) are planned for M8.
 *
 * @param id - Driver id from the `session.attach` command.
 * @param options - Driver options.
 * @returns The driver.
 */
export function createDriver(id: AgentDriverId, options: DriverOptions): AgentDriver {
  switch (id) {
    case 'fake':
      return new FakeAgentDriver(options.fakeSpeed);
    case 'claude-code':
      return new ClaudeCodeDriver(
        options.agentHome === undefined ? {} : { configDir: options.agentHome },
      );
    case 'gemini-cli':
      return new AcpDriver(geminiAcp, options.dataDir);
    case 'opencode':
      return new AcpDriver(openCodeAcp, options.dataDir);
    case 'aider':
      return new AiderDriver(options.dataDir);
    case 'codex':
      return new CodexDriver(
        options.dataDir,
        options.agentHome === undefined ? {} : { accountHome: options.agentHome },
      );
  }
}
