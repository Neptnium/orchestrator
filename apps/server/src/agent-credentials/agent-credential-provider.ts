import type { AgentCredentialVariable, AgentDriverId } from '@app/protocol';

/** What a provider is asked for: one session's agent, and its driver. */
export interface AgentCredentialSubject {
  /** Session whose agent the runner starts. */
  sessionId: string;
  /** The session's driver. */
  driver: AgentDriverId;
}

/**
 * Where the server gets the credential an agent CLI needs to reach its model.
 *
 * @remarks
 * The runner asks for it each time it starts a session's agent (see
 * `RunnerAgentCredentialController` and docs/protocol.md, "Agent
 * credential"), and hands the answer to the agent process only. One
 * implementation today, `EnvAgentCredentialProvider`: the server's own
 * environment, read on each request. A server-side model gateway (short-lived
 * per-session tokens and a base URL pointing at the server) would be another
 * implementation; the runner's drivers apply whatever variables they receive,
 * so they would not change. Implementations store nothing: no table, no file,
 * no cache that outlives a request.
 */
export interface AgentCredentialProvider {
  /**
   * Returns the credential of a session's agent.
   *
   * @param subject - Session and driver.
   * @returns The variables to set in the agent process's environment; an
   *   empty list when the driver needs no credential from the server (Codex
   *   logs in from inside the sandbox, the fake driver needs none).
   * @throws AgentCredentialNotConfigured when the driver needs a credential
   *   the server does not have.
   */
  credentialFor(subject: AgentCredentialSubject): Promise<AgentCredentialVariable[]>;
}

/** Injection token of the {@link AgentCredentialProvider}. */
export const AGENT_CREDENTIAL_PROVIDER = Symbol('AgentCredentialProvider');

/**
 * Thrown when a driver needs a credential the server does not have.
 *
 * @remarks
 * Its message is shown to the user as the reason the session failed, so it
 * names what to configure and never quotes a value.
 */
export class AgentCredentialNotConfigured extends Error {
  /**
   * Creates the error.
   *
   * @param driver - The driver without a credential.
   * @param message - What is missing, for the user.
   */
  constructor(
    readonly driver: AgentDriverId,
    message: string,
  ) {
    super(message);
    this.name = 'AgentCredentialNotConfigured';
  }
}
