import { Inject, Injectable } from '@nestjs/common';
import { MODEL_GATEWAY_API_OF_DRIVER, MODEL_GATEWAY_TOKEN_ENV } from '@app/protocol';
import {
  type AgentCredential,
  type AgentCredentialProvider,
  type AgentCredentialSubject,
  AgentCredentialNotConfigured,
} from '../agent-credentials/agent-credential-provider.js';
import { ModelApiKeysService } from './model-api-keys.service.js';
import { ModelGatewayTokensService } from './model-gateway-tokens.service.js';

/** Injection token of the provider a session without an API key falls back to. */
export const FALLBACK_AGENT_CREDENTIAL_PROVIDER = Symbol('FallbackAgentCredentialProvider');

/** The runner capability that applies a gateway credential. */
export const MODEL_GATEWAY_CAPABILITY = 'model_gateway';

/** Reason given when the session uses the gateway and its runner cannot. */
export const STALE_RUNNER_FOR_GATEWAY =
  "The session's owner has an API key, so its agent must use the model gateway, and the " +
  "sandbox's runner cannot (it does not announce model_gateway): rebuild the agents image " +
  '(ORCH_SANDBOX_AGENTS_IMAGE) from the same version as the server';

/**
 * {@link AgentCredentialProvider} of the model gateway: a session whose
 * owner has an API key for its driver's API gets a gateway token; any other
 * gets the fallback's credential (today's delivery).
 *
 * @remarks
 * docs/protocol.md, "Model gateway". The token goes in the API's
 * `MODEL_GATEWAY_TOKEN_ENV` and nothing else does: the runner points the
 * CLI at the gateway, which adds the key. Subscription logins never go
 * through the gateway (Anthropic's terms forbid relaying Claude.ai
 * credentials, DECISIONS.md "Q2"): a `claude-code` session without an
 * Anthropic API key gets the subscription token from the fallback as before,
 * and a `codex` one without an OpenAI key logs in inside its sandbox. A
 * runner that does not announce `model_gateway` would send the token to the
 * vendor instead, so the session fails with a reason that says to rebuild
 * the agents image.
 */
@Injectable()
export class ModelGatewayCredentialProvider implements AgentCredentialProvider {
  constructor(
    @Inject(ModelApiKeysService) private readonly keys: ModelApiKeysService,
    @Inject(ModelGatewayTokensService) private readonly tokens: ModelGatewayTokensService,
    @Inject(FALLBACK_AGENT_CREDENTIAL_PROVIDER) private readonly fallback: AgentCredentialProvider,
  ) {}

  /**
   * Returns the credential of a session's agent.
   *
   * @param subject - Session, driver, owner, sandbox and runner address.
   * @returns A gateway credential, or the fallback's.
   * @throws AgentCredentialNotConfigured when the runner cannot use the
   *   gateway, or from the fallback.
   */
  async credentialFor(subject: AgentCredentialSubject): Promise<AgentCredential> {
    const api = MODEL_GATEWAY_API_OF_DRIVER[subject.driver];
    if (api === null || !(await this.keys.has(subject.ownerId, api))) {
      return this.fallback.credentialFor(subject);
    }
    if (!subject.sandbox.runnerCapabilities.includes(MODEL_GATEWAY_CAPABILITY)) {
      throw new AgentCredentialNotConfigured(subject.driver, STALE_RUNNER_FOR_GATEWAY);
    }
    const token = await this.tokens.issue({
      sessionId: subject.sessionId,
      api,
      sandboxId: subject.sandbox.id,
      generation: subject.sandbox.generation,
      peerAddress: subject.peerAddress,
    });
    return {
      variables: [{ name: MODEL_GATEWAY_TOKEN_ENV[api], value: token }],
      modelGateway: { api },
    };
  }
}
