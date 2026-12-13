import type { AgentCredentialVariable, AgentDriverId, ModelGatewayGrant } from '@app/protocol';

/** What a provider is asked for: one session's agent, its driver, owner and sandbox. */
export interface AgentCredentialSubject {
  /** Session whose agent the runner starts. */
  sessionId: string;
  /** The session's driver. */
  driver: AgentDriverId;
  /** The session's owner, whose API keys a gateway credential uses. */
  ownerId: string;
  /** The sandbox of the runner that asks. */
  sandbox: {
    /** Sandbox id. */
    id: string;
    /** The generation of the runner token that asks. */
    generation: number;
    /** What its runner announced (`RunnerCapability` values). */
    runnerCapabilities: readonly string[];
  };
  /** Address the runner asked from, already checked against its sandbox's. */
  peerAddress: string;
}

/** What a provider answers: variables for the agent process, and whether they open the model gateway. */
export interface AgentCredential {
  /** The variables to set in the agent process's environment; empty for none. */
  variables: AgentCredentialVariable[];
  /** Set when the only variable is a model gateway token (`AgentCredentialPayload.modelGateway`). */
  modelGateway?: ModelGatewayGrant;
}

/**
 * Where the server gets the credential an agent CLI needs to reach its model.
 *
 * @remarks
 * The runner asks for it each time it starts a session's agent (see
 * `RunnerAgentCredentialController` and docs/protocol.md, "Agent
 * credential"), and hands the answer to the agent process only. The server
 * composes two implementations: `ModelGatewayCredentialProvider` issues a
 * gateway token when the session's owner has an API key for the driver's
 * API (docs/protocol.md, "Model gateway"), and otherwise defers to
 * `EnvAgentCredentialProvider`, the server's own environment (the Claude
 * subscription token). The runner's drivers apply whatever they receive.
 * Implementations keep nothing that outlives a request but the gateway
 * token's hash.
 */
export interface AgentCredentialProvider {
  /**
   * Returns the credential of a session's agent.
   *
   * @param subject - Session, driver, owner, sandbox and runner address.
   * @returns The credential; an empty list of variables when the driver
   *   needs none from the server (Codex logs in from inside the sandbox
   *   without an API key, the fake driver needs none).
   * @throws AgentCredentialNotConfigured when the driver needs a credential
   *   the server does not have, or the runner cannot apply it.
   */
  credentialFor(subject: AgentCredentialSubject): Promise<AgentCredential>;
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
