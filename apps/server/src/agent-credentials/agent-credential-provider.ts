import type { AgentCredentialVariable, AgentDriverId, ModelGatewayApi } from '@app/protocol';

/** What a provider is asked for: one session's agent, and its driver. */
export interface AgentCredentialSubject {
  /** Session whose agent the runner starts. */
  sessionId: string;
  /** The session's driver. */
  driver: AgentDriverId;
  /** Vendor of the requested gateway grant for multi-provider agents. */
  api?: ModelGatewayApi;
  /** Runner generation checked by the credential route before delivery. */
  sandbox?: { id: string; generation: number };
}

/**
 * An API key of a session's owner, for the model gateway.
 *
 * @remarks
 * `value` is a secret: the server relays it to the vendor and never gives
 * it to a sandbox (docs/protocol.md, "Model gateway").
 */
export interface AgentApiKey {
  /** The vendor API the key opens. */
  vendor: ModelGatewayApi;
  /** The key. */
  value: string;
  /** The agent account it belongs to; null when it comes from the server's environment. */
  accountId: string | null;
}

/**
 * Where the server gets the credential an agent CLI needs to reach its model.
 *
 * @remarks
 * The runner asks for it each time it starts a session's agent (see
 * `RunnerAgentCredentialController` and docs/protocol.md, "Agent
 * credential"), and hands the answer to the agent process only. One
 * implementation today, `EnvAgentCredentialProvider`: the server's own
 * environment, read on each request. {@link AgentCredentialProvider.apiKeyFor}
 * serves the model gateway: when it answers a key, the session's agent gets
 * a gateway token instead of {@link AgentCredentialProvider.credentialFor}'s
 * credential, and the server relays its model requests with the key
 * (docs/protocol.md, "Model gateway"). The agent accounts store (Q2)
 * implements both for each user's default account. Implementations store
 * nothing: no table, no file, no cache that outlives a request.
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

  /**
   * Returns the API key a session's agent reaches its model with, through
   * the model gateway.
   *
   * @remarks
   * The key of the session owner's default account for the session's driver
   * when that account is an API key (`claude-code`: Anthropic, `codex`:
   * OpenAI); null when it is a subscription (a pasted `claude setup-token`,
   * a CLI sign-in) or there is none. A subscription is never relayed through
   * the gateway (Anthropic's terms, DECISIONS.md "Q2"). The value is
   * registered with the redactor before it is returned. The server asks
   * when the runner starts the agent (a key: a gateway token instead of
   * {@link credentialFor}'s credential) and again at each request the
   * gateway relays (no key, or one of another vendor: `key_not_configured`),
   * so a changed or removed key takes effect at once.
   *
   * @param subject - Session and driver.
   * @returns The key, or null.
   */
  apiKeyFor(subject: AgentCredentialSubject): Promise<AgentApiKey | null>;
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
