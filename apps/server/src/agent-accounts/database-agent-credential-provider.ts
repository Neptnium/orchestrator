import { MODEL_GATEWAY_API_OF_DRIVER, type AgentCredentialVariable } from '@app/protocol';
import {
  type AgentApiKey,
  type AgentCredentialProvider,
  type AgentCredentialSubject,
  AgentCredentialNotConfigured,
} from '../agent-credentials/agent-credential-provider.js';
import { EnvAgentCredentialProvider } from '../agent-credentials/env-agent-credential-provider.js';
import type { Db, DbOrTx } from '../db/database.js';
import { SealedValueError } from '../environment/environment-cipher.js';
import {
  lockAccountPolicy,
  lockActiveAgentAccount,
  resolveSessionAgentAccount,
} from './agent-account-access.js';
import type { AgentAccountsService } from './agent-accounts.service.js';
import { environmentAgentAccountsImported } from './environment-accounts.js';

/** What the environment serves once its credentials are accounts: nothing. */
const NO_ENVIRONMENT_CREDENTIALS = new EnvAgentCredentialProvider({
  claudeCodeOauthToken: null,
  anthropicApiKey: null,
  openaiApiKey: null,
});

/** Resolves a session's selected account afresh for credential and gateway requests. */
export class DatabaseAgentCredentialProvider implements AgentCredentialProvider {
  constructor(
    private readonly db: Db,
    private readonly accounts: AgentAccountsService,
    private readonly fallback: AgentCredentialProvider,
  ) {}

  /**
   * Picks what stands in for a session without an account: the credentials
   * of the environment until they are imported as organization accounts,
   * nothing from then on.
   *
   * @remarks
   * Decided from Postgres, and before the session's account is read. On a
   * server that did not run the import itself the variables are still in
   * its configuration; and read after the accounts, an import finishing in
   * between would show no account and then the marker, and refuse a session
   * the variable or the account serves.
   *
   * @param db - Connection or transaction of the request.
   * @returns The provider to fall back to.
   */
  private async environment(db: DbOrTx): Promise<AgentCredentialProvider> {
    return (await environmentAgentAccountsImported(db))
      ? NO_ENVIRONMENT_CREDENTIALS
      : this.fallback;
  }

  /**
   * Serves a subscription credential or confirms the selected account's home mount.
   * @param subject - Session and driver.
   * @returns Variables for the agent process, or an empty list for a mounted account.
   */
  async credentialFor(subject: AgentCredentialSubject): Promise<AgentCredentialVariable[]> {
    return this.db.transaction().execute(async (tx) => {
      const environment = await this.environment(tx);
      const session = await tx
        .selectFrom('sessions')
        .selectAll()
        .where('id', '=', subject.sessionId)
        .executeTakeFirst();
      if (session === undefined) return environment.credentialFor(subject);
      await lockAccountPolicy(tx, session.agent_account_organization_id);
      const { account, selected } = await resolveSessionAgentAccount(tx, session);
      if (account === undefined) {
        if (selected) throw this.unavailable(subject);
        return environment.credentialFor(subject);
      }
      if (session.sandbox_id === null) throw this.unavailable(subject);
      if (account.kind === 'cli_login' && !account.signed_in)
        throw new AgentCredentialNotConfigured(
          subject.driver,
          'The selected account has not completed sign-in',
        );
      if (account.kind === 'api_key' && account.agent !== 'gemini-cli') {
        throw new AgentCredentialNotConfigured(
          subject.driver,
          'An API key must be used through the model gateway',
        );
      }
      const sandbox = await tx
        .selectFrom('sandboxes')
        .select(['agent_home_account_id', 'generation'])
        .where('id', '=', session.sandbox_id)
        .executeTakeFirstOrThrow();
      if (
        subject.sandbox !== undefined &&
        (subject.sandbox.id !== session.sandbox_id ||
          subject.sandbox.generation !== sandbox.generation)
      )
        throw this.unavailable(subject);
      if (account.kind === 'cli_login' && sandbox.agent_home_account_id !== account.id)
        throw new AgentCredentialNotConfigured(
          subject.driver,
          'Start a sandbox with the selected sign-in account',
        );
      if (!(await lockActiveAgentAccount(tx, account.id))) throw this.unavailable(subject);
      const variables: AgentCredentialVariable[] =
        account.kind === 'cli_login'
          ? []
          : [
              {
                name: account.agent === 'gemini-cli' ? 'GEMINI_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN',
                value: this.open(account, subject),
              },
            ];
      await tx
        .insertInto('agent_account_deliveries')
        .values({
          session_id: session.id,
          sandbox_id: session.sandbox_id,
          account_id: account.id,
          user_id: session.owner_id,
          generation: sandbox.generation,
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
      return variables;
    });
  }

  /**
   * Reads an API key for server-side requests only.
   * @param subject - Session and driver.
   * @returns The selected key, or a fallback when no credential was selected.
   */
  async apiKeyFor(subject: AgentCredentialSubject): Promise<AgentApiKey | null> {
    const environment = await this.environment(this.db);
    const session = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('id', '=', subject.sessionId)
      .executeTakeFirst();
    if (session === undefined) return environment.apiKeyFor(subject);
    const { account, selected } = await resolveSessionAgentAccount(this.db, session);
    if (account === undefined) {
      if (selected) throw this.unavailable(subject);
      return environment.apiKeyFor(subject);
    }
    const vendor = account.provider ?? MODEL_GATEWAY_API_OF_DRIVER[subject.driver];
    if (
      account.kind !== 'api_key' ||
      vendor === null ||
      (subject.api !== undefined && vendor !== subject.api)
    )
      return null;
    return { vendor, value: this.open(account, subject), accountId: account.id };
  }

  private open(
    account: Parameters<AgentAccountsService['openSecret']>[0],
    subject: AgentCredentialSubject,
  ): string {
    try {
      return this.accounts.openSecret(account);
    } catch (error) {
      if (!(error instanceof SealedValueError)) throw error;
      throw new AgentCredentialNotConfigured(
        subject.driver,
        'The selected account was stored with an encryption key the server no longer has; paste it again in Settings, Agent accounts',
      );
    }
  }

  private unavailable(subject: AgentCredentialSubject): AgentCredentialNotConfigured {
    return new AgentCredentialNotConfigured(
      subject.driver,
      'The selected agent account is no longer available',
    );
  }
}
