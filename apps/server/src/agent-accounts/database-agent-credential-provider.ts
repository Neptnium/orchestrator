import {
  type AgentAccountAgent,
  type AgentCredentialEnvName,
  type AgentCredentialVariable,
  classifyAgentSecret,
  isAgentAccountAgent,
  usesModelProvider,
} from '@app/protocol';
import {
  type AgentApiKey,
  type AgentCredentialProvider,
  type AgentCredentialSubject,
  AgentCredentialNotConfigured,
} from '../agent-credentials/agent-credential-provider.js';
import type { Db } from '../db/database.js';
import type { AgentAccountRow } from '../db/schema.js';
import { SealedValueError } from '../environment/environment-cipher.js';
import { AGENT_NAMES, type AgentAccountsService } from './agent-accounts.service.js';

/** The variable each pasted kind is set in, per agent, when the stored text no longer classifies. */
const FALLBACK_VARIABLES: Readonly<Record<AgentAccountAgent, AgentCredentialEnvName>> = {
  'claude-code': 'ANTHROPIC_API_KEY',
  codex: 'OPENAI_API_KEY',
  'gemini-cli': 'GEMINI_API_KEY',
  opencode: 'OPENAI_API_KEY',
  aider: 'OPENAI_API_KEY',
};

/**
 * {@link AgentCredentialProvider} backed by the session owner's agent
 * accounts (docs/protocol.md, "Agent accounts"), falling back to another
 * provider (the server's environment) when the owner has no default account
 * for the session's driver.
 *
 * @remarks
 * Read on each request, nothing cached. A pasted key or token is opened,
 * registered with the redactor and answered in its variable
 * (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`). A CLI
 * sign-in answers no variable: the agent finds the CLI's own credentials on
 * the account's volume, which the session's container mounts when it was
 * provisioned with that account (`sandboxes.agent_home_account_id`);
 * otherwise the session must be restarted to mount it.
 */
export class DatabaseAgentCredentialProvider implements AgentCredentialProvider {
  /**
   * Creates the provider.
   *
   * @param db - Database.
   * @param accounts - The accounts store, which opens sealed secrets.
   * @param fallback - Asked when the owner has no default account of the driver.
   */
  constructor(
    private readonly db: Db,
    private readonly accounts: AgentAccountsService,
    private readonly fallback: AgentCredentialProvider,
  ) {}

  /**
   * Returns the credential of a session's agent.
   *
   * @param subject - Session and driver.
   * @returns The variables for the agent process; none for a CLI sign-in.
   * @throws AgentCredentialNotConfigured when the default account cannot be
   *   used (unreadable secret, sign-in not complete, volume not mounted), or
   *   from the fallback.
   */
  async credentialFor(subject: AgentCredentialSubject): Promise<AgentCredentialVariable[]> {
    const found = await this.defaultOf(subject);
    if (found === null) return this.fallback.credentialFor(subject);
    const { agent, account, homeAccountId } = found;
    if (account.kind === 'cli_login') {
      if (!account.signed_in) {
        throw new AgentCredentialNotConfigured(
          subject.driver,
          `The ${AGENT_NAMES[agent]} sign-in of Settings, Agent accounts has not completed; sign in again`,
        );
      }
      if (homeAccountId !== account.id) {
        throw new AgentCredentialNotConfigured(
          subject.driver,
          `This session started before the ${AGENT_NAMES[agent]} sign-in became your default account; restart the session to use it`,
        );
      }
      return [];
    }
    const value = this.open(agent, account, subject);
    const name =
      classifyAgentSecret(agent, value)?.variable ??
      (account.kind === 'oauth_token' ? 'CLAUDE_CODE_OAUTH_TOKEN' : FALLBACK_VARIABLES[agent]);
    return [{ name, value }];
  }

  /**
   * Returns the API key of a session's agent, for a model gateway.
   *
   * @param subject - Session and driver.
   * @returns The default account's key when it is an API key; else the
   *   fallback's answer when there is no default account; else null.
   * @throws AgentCredentialNotConfigured when the key cannot be opened.
   */
  async apiKeyFor(subject: AgentCredentialSubject): Promise<AgentApiKey | null> {
    const found = await this.defaultOf(subject);
    if (found === null) return this.fallback.apiKeyFor(subject);
    const { agent, account } = found;
    if (account.kind !== 'api_key' || agent === 'gemini-cli') return null;
    return {
      vendor: account.provider ?? (agent === 'claude-code' ? 'anthropic' : 'openai'),
      value: this.open(agent, account, subject),
      accountId: account.id,
    };
  }

  /**
   * Reads the session's owner, its container's mounted account, and the
   * owner's default account of the session's driver.
   *
   * @param subject - Session and driver.
   * @returns The default account and the mounted one, or null when the
   *   driver takes no account or the owner has no default.
   */
  private async defaultOf(subject: AgentCredentialSubject): Promise<{
    agent: AgentAccountAgent;
    account: AgentAccountRow;
    homeAccountId: string | null;
  } | null> {
    if (!isAgentAccountAgent(subject.driver)) return null;
    const session = await this.db
      .selectFrom('sessions')
      .leftJoin('sandboxes', 'sandboxes.id', 'sessions.sandbox_id')
      .select(['sessions.owner_id', 'sandboxes.agent_home_account_id'])
      .where('sessions.id', '=', subject.sessionId)
      .executeTakeFirst();
    if (session === undefined) return null;
    const account = await this.accounts.defaultAccount(
      this.db,
      session.owner_id,
      subject.driver,
      usesModelProvider(subject.driver) ? (subject.api ?? null) : null,
    );
    if (account === undefined) return null;
    return { agent: subject.driver, account, homeAccountId: session.agent_home_account_id ?? null };
  }

  /**
   * Opens a pasted secret; an unreadable one is a reason the session fails with.
   *
   * @param agent - The agent.
   * @param account - The default account.
   * @param subject - Session and driver.
   * @returns The key or token.
   * @throws AgentCredentialNotConfigured when the server cannot open it.
   */
  private open(
    agent: AgentAccountAgent,
    account: AgentAccountRow,
    subject: AgentCredentialSubject,
  ): string {
    try {
      return this.accounts.openSecret(account);
    } catch (error) {
      if (!(error instanceof SealedValueError)) throw error;
      throw new AgentCredentialNotConfigured(
        subject.driver,
        `Your default ${AGENT_NAMES[agent]} key or token was stored with an encryption key the server no longer has; paste it again in Settings, Agent accounts`,
      );
    }
  }
}
