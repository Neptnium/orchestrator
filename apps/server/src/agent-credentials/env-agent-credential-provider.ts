import {
  type AgentCredentialVariable,
  MODEL_GATEWAY_API_OF_DRIVER,
  usesModelProvider,
} from '@app/protocol';
import type { AppConfig } from '../config/config.js';
import {
  type AgentApiKey,
  type AgentCredentialProvider,
  type AgentCredentialSubject,
  AgentCredentialNotConfigured,
} from './agent-credential-provider.js';

/** Reason given when a `claude-code` session asks and the server has no token. */
export const CLAUDE_TOKEN_NOT_CONFIGURED =
  'CLAUDE_CODE_OAUTH_TOKEN is not configured on the server';

/**
 * {@link AgentCredentialProvider} that reads the credentials from the
 * server's own environment, on each request.
 *
 * @remarks
 * `claude-code` gets `CLAUDE_CODE_OAUTH_TOKEN` (the Claude subscription token
 * of `agentCredentials.claudeCodeOauthToken`, registered for redaction when
 * the server starts). `codex` and `fake` get none: Codex logs in with a
 * device code inside the sandbox. `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`
 * are the API keys of every user ({@link apiKeyFor}): with one, the
 * driver's sessions use the model gateway, and the subscription token is not
 * served to them. Nothing is cached: a value changed in the environment
 * reaches the next agent start after a server restart.
 */
export class EnvAgentCredentialProvider implements AgentCredentialProvider {
  /**
   * Creates the provider.
   *
   * @param credentials - The server configuration's agent credentials.
   */
  constructor(private readonly credentials: AppConfig['agentCredentials']) {}

  /**
   * Returns the credential of a session's agent.
   *
   * @param subject - Session and driver.
   * @returns The Claude token for `claude-code`; nothing for the other drivers.
   * @throws AgentCredentialNotConfigured for `claude-code` without a token.
   */
  credentialFor(subject: AgentCredentialSubject): Promise<AgentCredentialVariable[]> {
    switch (subject.driver) {
      case 'claude-code': {
        const token = this.credentials.claudeCodeOauthToken;
        if (token === null) {
          return Promise.reject(
            new AgentCredentialNotConfigured(subject.driver, CLAUDE_TOKEN_NOT_CONFIGURED),
          );
        }
        return Promise.resolve([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: token }]);
      }
      case 'gemini-cli':
      case 'opencode':
      case 'aider':
        return Promise.reject(
          new AgentCredentialNotConfigured(
            subject.driver,
            'Add a provider API key in Settings, Agent accounts',
          ),
        );
      case 'codex':
      case 'fake':
        return Promise.resolve([]);
    }
  }

  /**
   * Returns the server-wide API key of a session's driver.
   *
   * @remarks
   * Already registered with the redactor when the server started
   * (`registerConfigSecrets`).
   *
   * @param subject - Session and driver.
   * @returns `ANTHROPIC_API_KEY` for `claude-code`, `OPENAI_API_KEY` for
   *   `codex`, with no account; null when it is not set, and for `fake`.
   */
  apiKeyFor(subject: AgentCredentialSubject): Promise<AgentApiKey | null> {
    const vendor = usesModelProvider(subject.driver)
      ? (subject.api ?? null)
      : MODEL_GATEWAY_API_OF_DRIVER[subject.driver];
    const value =
      vendor === 'anthropic'
        ? this.credentials.anthropicApiKey
        : vendor === 'openai'
          ? this.credentials.openaiApiKey
          : null;
    return Promise.resolve(
      vendor === null || value === null ? null : { vendor, value, accountId: null },
    );
  }
}
