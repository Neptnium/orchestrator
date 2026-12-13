import { randomUUID } from 'node:crypto';
import { type HttpException, Inject, Injectable } from '@nestjs/common';
import {
  ACTIVE_AGENT_LOGIN_STATUSES,
  AGENT_ACCOUNT_AGENTS,
  AGENT_DRIVER_LABELS,
  type AgentKeyProvider,
  usesModelProvider,
  AGENT_ACCOUNT_ERROR_HTTP_STATUS,
  type AddAgentAccountRequest,
  type AgentAccount,
  type AgentAccountAgent,
  type AgentAccountErrorCode,
  type AgentAccountKind,
  type AgentAccountsAgentSummary,
  type AgentAccountsList,
  type AgentAccountStatus,
  type AgentCredentialSource,
  type AgentLogin,
  classifyAgentSecret,
  MAX_AGENT_ACCOUNTS_PER_USER,
  maskAgentSecret,
  type SetDefaultAgentAccountRequest,
} from '@app/protocol';
import { sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { AgentAccountRow } from '../db/schema.js';
import {
  type EnvironmentKeys,
  openFor,
  type SealedValue,
  SealedValueError,
  sealFor,
} from '../environment/environment-cipher.js';
import { registerSecretForRedaction } from '../source-control/source-control-secrets.js';
import { agentLoginView } from './agent-login-view.js';

/**
 * Builds the HTTP error of an agent account route.
 *
 * @param code - The `AgentAccountError` code.
 * @param message - Reason for the user; never quotes a pasted secret.
 * @returns The exception, with an `AgentAccountError` body.
 */
export function agentAccountError(code: AgentAccountErrorCode, message: string): HttpException {
  return apiError(AGENT_ACCOUNT_ERROR_HTTP_STATUS[code], message, { code });
}

/** Display name of each agent, in messages. */
export const AGENT_NAMES = AGENT_DRIVER_LABELS;

/** Label an account gets when the user gives none. */
const DEFAULT_LABELS: Readonly<Record<'claude-code' | 'codex', Record<AgentAccountKind, string>>> =
  {
    'claude-code': {
      api_key: 'Anthropic API key',
      oauth_token: 'Claude token (setup-token)',
      cli_login: 'Claude sign-in',
    },
    codex: {
      api_key: 'OpenAI API key',
      oauth_token: 'Token',
      cli_login: 'ChatGPT sign-in (Codex)',
    },
  };

/** Why a pasted text was refused, per agent. */
const INVALID_SECRET: Readonly<Record<AgentAccountAgent, string>> = {
  'claude-code':
    'This is neither an Anthropic API key (sk-ant-api…) nor a token from claude setup-token (sk-ant-oat…)',
  codex: 'This is not an OpenAI API key (sk-…)',
  'gemini-cli': 'Paste a Gemini API key from Google AI Studio',
  opencode: 'Paste an Anthropic or OpenAI API key',
  aider: 'Paste an Anthropic or OpenAI API key',
};

/**
 * Builds the additional authenticated data of an account's secret.
 *
 * @param accountId - Account id.
 * @returns `agent-account\0<id>`: the envelope only opens on its own row.
 */
function accountData(accountId: string): string {
  return `agent-account\0${accountId}`;
}

/**
 * Tells whether a row is usable by sessions, without opening its secret.
 *
 * @param row - The account.
 * @param keys - The server's keys.
 * @returns Its status.
 */
export function accountStatus(
  row: Pick<AgentAccountRow, 'kind' | 'signed_in' | 'key_id'>,
  keys: EnvironmentKeys,
): AgentAccountStatus {
  if (row.kind === 'cli_login') return row.signed_in ? 'ready' : 'sign_in_needed';
  const known = [keys.current, ...keys.previous].some((key) => key?.id === row.key_id);
  return known ? 'ready' : 'unreadable';
}

/**
 * The agent accounts of each user (docs/protocol.md, "Agent accounts"): a
 * pasted key or token, or a CLI sign-in whose credentials stay on the
 * account's volume.
 *
 * @remarks
 * Pasted secrets are sealed with the settings encryption (purpose
 * `agent_account`, the account id as additional data) and registered with
 * the redactor when stored, opened, and at start; nothing here ever answers
 * one back or logs it: lists carry the masked hint only. The account changes
 * of a user are serialized by a lock on the user's row.
 */
@Injectable()
export class AgentAccountsService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('agent-accounts');
  }

  /** True when the server can seal a pasted secret (it has `ORCH_ENVIRONMENT_KEY`). */
  get encryptionAvailable(): boolean {
    return this.config.environmentKeys.current !== null;
  }

  /**
   * Lists a user's accounts, what each agent's sessions use, and the
   * sign-ins still running.
   *
   * @param userId - The logged-in user.
   * @returns `AgentAccountsList`; never a secret.
   */
  async list(userId: string): Promise<AgentAccountsList> {
    const rows = await this.db
      .selectFrom('agent_accounts')
      .selectAll()
      .where('user_id', '=', userId)
      .where('removing', '=', false)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const logins = await this.db
      .selectFrom('agent_logins')
      .selectAll()
      .where('user_id', '=', userId)
      .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
      .orderBy('created_at')
      .execute();
    return {
      accounts: rows.map((row) => this.view(row)),
      agents: AGENT_ACCOUNT_AGENTS.map((agent) => this.summary(agent, rows)),
      logins: logins.map((row): AgentLogin => agentLoginView(row, this.config.sandbox.agentsImage)),
      encryptionAvailable: this.encryptionAvailable,
    };
  }

  /**
   * Stores a pasted key or token.
   *
   * @remarks
   * The first account of an agent becomes its default, and so does one added
   * with `makeDefault`.
   *
   * @param userId - The logged-in user.
   * @param request - The agent, the secret, an optional label.
   * @returns The account, masked.
   * @throws HttpException `invalid_secret`, `encryption_key_missing` or
   *   `limit_reached`.
   */
  async add(userId: string, request: AddAgentAccountRequest): Promise<AgentAccount> {
    const format = classifyAgentSecret(request.agent, request.secret);
    if (format === null) throw agentAccountError('invalid_secret', INVALID_SECRET[request.agent]);
    const value = request.secret.trim();
    const provider = usesModelProvider(request.agent)
      ? format.variable === 'ANTHROPIC_API_KEY'
        ? 'anthropic'
        : 'openai'
      : null;
    const label =
      request.label ??
      (request.agent === 'claude-code' || request.agent === 'codex'
        ? DEFAULT_LABELS[request.agent][format.kind]
        : provider === 'anthropic'
          ? 'Anthropic API key'
          : provider === 'openai'
            ? 'OpenAI API key'
            : 'Gemini API key');
    // Before anything else can see it, an error message included.
    registerSecretForRedaction(value);
    const key = this.config.environmentKeys.current;
    if (key === null) {
      throw agentAccountError(
        'encryption_key_missing',
        'The server has no ORCH_ENVIRONMENT_KEY, so it cannot store a key or token',
      );
    }
    const id = randomUUID();
    const sealed = sealFor('agent_account', key, accountData(id), value);
    const row = await this.db.transaction().execute(async (tx) => {
      await this.lockUser(tx, userId);
      await this.assertRoom(tx, userId);
      const hasDefault = await this.defaultRow(tx, userId, request.agent, provider);
      const makeDefault = request.makeDefault === true || hasDefault === undefined;
      if (makeDefault) await this.clearDefault(tx, userId, request.agent, provider);
      return tx
        .insertInto('agent_accounts')
        .values({
          id,
          user_id: userId,
          agent: request.agent,
          kind: format.kind,
          label,
          provider,
          sealed: sealed.sealed,
          key_id: sealed.keyId,
          hint: maskAgentSecret(format, value),
          is_default: makeDefault,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    this.logger.info('agent account added', {
      userId,
      accountId: id,
      agent: row.agent,
      kind: row.kind,
    });
    return this.view(row);
  }

  /**
   * Removes an account.
   *
   * @remarks
   * A pasted secret's row is deleted at once. A `cli_login` account is
   * marked as being removed: its running sign-in is cancelled, and the
   * sign-ins' background work deletes its volume (once no container uses it)
   * and then the row. When the default goes, the newest other usable account
   * of the agent becomes the default.
   *
   * @param userId - The logged-in user.
   * @param accountId - The account.
   * @throws HttpException `not_found`.
   */
  async remove(userId: string, accountId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.lockUser(tx, userId);
      const row = await tx
        .selectFrom('agent_accounts')
        .selectAll()
        .where('id', '=', accountId)
        .where('user_id', '=', userId)
        .where('removing', '=', false)
        .executeTakeFirst();
      if (row === undefined) throw agentAccountError('not_found', 'No such agent account');
      if (row.kind === 'cli_login') {
        await tx
          .updateTable('agent_logins')
          .set({
            status: 'cancelled',
            finished_at: sql<Date>`now()`,
            updated_at: sql<Date>`now()`,
            code_sealed: null,
            code_key_id: null,
          })
          .where('account_id', '=', row.id)
          .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
          .execute();
        await tx
          .updateTable('agent_accounts')
          .set({ removing: true, is_default: false, updated_at: sql<Date>`now()` })
          .where('id', '=', row.id)
          .execute();
      } else {
        await tx.deleteFrom('agent_accounts').where('id', '=', row.id).execute();
      }
      if (row.is_default) await this.promoteDefault(tx, userId, row.agent, row.provider);
    });
    this.logger.info('agent account removed', { userId, accountId });
  }

  /**
   * Sets an agent's default account, or none.
   *
   * @param userId - The logged-in user.
   * @param request - The agent and a `ready` account of it, or null.
   * @returns The list after the change.
   * @throws HttpException `not_found` (no such account of that agent) or
   *   `not_ready` (its CLI has not signed in, or its secret is unreadable).
   */
  async setDefault(
    userId: string,
    request: SetDefaultAgentAccountRequest,
  ): Promise<AgentAccountsList> {
    await this.db.transaction().execute(async (tx) => {
      await this.lockUser(tx, userId);
      if (request.accountId === null) {
        await this.clearDefault(tx, userId, request.agent);
        return;
      }
      const row = await tx
        .selectFrom('agent_accounts')
        .selectAll()
        .where('id', '=', request.accountId)
        .where('user_id', '=', userId)
        .where('agent', '=', request.agent)
        .where('removing', '=', false)
        .executeTakeFirst();
      if (row === undefined) throw agentAccountError('not_found', 'No such agent account');
      if (accountStatus(row, this.config.environmentKeys) !== 'ready') {
        throw agentAccountError(
          'not_ready',
          row.kind === 'cli_login'
            ? 'This sign-in has not completed yet'
            : 'This key or token was stored with an encryption key the server no longer has; paste it again',
        );
      }
      if (row.is_default) return;
      await this.clearDefault(tx, userId, request.agent, row.provider);
      await tx
        .updateTable('agent_accounts')
        .set({ is_default: true, updated_at: sql<Date>`now()` })
        .where('id', '=', row.id)
        .execute();
    });
    return this.list(userId);
  }

  /**
   * Reads a user's default account of an agent.
   *
   * @param db - Connection or transaction.
   * @param userId - The user.
   * @param agent - The agent.
   * @param provider - Model provider for a driver with several providers.
   * @returns The row, or undefined when the agent has no default.
   */
  defaultAccount(
    db: DbOrTx,
    userId: string,
    agent: AgentAccountAgent,
    provider: AgentKeyProvider | null = null,
  ): Promise<AgentAccountRow | undefined> {
    return this.defaultRow(db, userId, agent, provider);
  }

  /**
   * Tells what a user's sessions of an agent take their credential from.
   *
   * @param db - Connection or transaction.
   * @param userId - The user.
   * @param agent - The agent.
   * @returns The source; `account` only for a default account that is ready.
   */
  async sourceFor(
    db: DbOrTx,
    userId: string,
    agent: AgentAccountAgent,
  ): Promise<AgentCredentialSource> {
    const row = await this.defaultRow(db, userId, agent);
    return this.sourceOf(agent, row);
  }

  /**
   * Opens the secret of a pasted account and registers it with the redactor.
   *
   * @param row - The account (`api_key` or `oauth_token`).
   * @returns The key or token.
   * @throws SealedValueError when the server cannot open it.
   * @throws Error for a `cli_login` account, which has no secret.
   */
  openSecret(row: Pick<AgentAccountRow, 'id' | 'sealed' | 'key_id'>): string {
    if (row.sealed === null || row.key_id === null) throw new Error('This account has no secret');
    const value = openFor('agent_account', this.config.environmentKeys, accountData(row.id), {
      sealed: row.sealed,
      keyId: row.key_id,
    });
    registerSecretForRedaction(value);
    return value;
  }

  /**
   * Seals a value for one sign-in (the code a user pastes, on its way to the CLI).
   *
   * @param loginId - The sign-in.
   * @param value - The code.
   * @returns The envelope and the key's id.
   * @throws HttpException `encryption_key_missing` without a key.
   */
  sealLoginCode(loginId: string, value: string): SealedValue {
    const key = this.config.environmentKeys.current;
    if (key === null) {
      throw agentAccountError(
        'encryption_key_missing',
        'The server has no ORCH_ENVIRONMENT_KEY, so it cannot relay a sign-in code',
      );
    }
    return sealFor('agent_account', key, `agent-login\0${loginId}`, value);
  }

  /**
   * Opens a sign-in's code.
   *
   * @param loginId - The sign-in.
   * @param stored - The envelope and the id of the key that sealed it.
   * @returns The code.
   * @throws SealedValueError when the server cannot open it.
   */
  openLoginCode(loginId: string, stored: SealedValue): string {
    return openFor('agent_account', this.config.environmentKeys, `agent-login\0${loginId}`, stored);
  }

  /**
   * Prepares the stored secrets at server start: seals again with the
   * current key what a former key sealed, and registers every secret that
   * opens with the redactor. One no key opens is reported by count; its
   * account lists as `unreadable`.
   */
  async start(): Promise<void> {
    const rows = await this.db
      .selectFrom('agent_accounts')
      .select(['id', 'sealed', 'key_id'])
      .where('sealed', 'is not', null)
      .execute();
    const current = this.config.environmentKeys.current;
    let resealed = 0;
    let unreadable = 0;
    for (const row of rows) {
      let value: string;
      try {
        value = this.openSecret(row);
      } catch (error) {
        if (!(error instanceof SealedValueError)) throw error;
        unreadable++;
        continue;
      }
      if (current === null || row.key_id === current.id) continue;
      const sealed = sealFor('agent_account', current, accountData(row.id), value);
      await this.db
        .updateTable('agent_accounts')
        .set({ sealed: sealed.sealed, key_id: sealed.keyId })
        .where('id', '=', row.id)
        .where('key_id', '=', row.key_id)
        .execute();
      resealed++;
    }
    if (resealed > 0) {
      this.logger.info('agent account secrets sealed again with the current key', {
        count: resealed,
      });
    }
    if (unreadable > 0) {
      this.logger.warn(
        'agent account secrets were sealed with a key this server does not have; paste them again',
        { count: unreadable },
      );
    }
  }

  /**
   * Locks a user's row, so their account changes run one at a time.
   *
   * @param tx - Transaction.
   * @param userId - The user.
   */
  async lockUser(tx: Tx, userId: string): Promise<void> {
    await tx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().execute();
  }

  /**
   * Throws when a user already has the most accounts allowed.
   *
   * @param tx - Transaction holding the user's lock.
   * @param userId - The user.
   * @throws HttpException `limit_reached`.
   */
  async assertRoom(tx: Tx, userId: string): Promise<void> {
    const { count } = await tx
      .selectFrom('agent_accounts')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('user_id', '=', userId)
      .where('removing', '=', false)
      .executeTakeFirstOrThrow();
    if (Number(count) >= MAX_AGENT_ACCOUNTS_PER_USER) {
      throw agentAccountError(
        'limit_reached',
        `At most ${MAX_AGENT_ACCOUNTS_PER_USER.toString()} agent accounts; remove one first`,
      );
    }
  }

  /**
   * Makes an account the default of its agent when the agent has none.
   *
   * @param tx - Transaction holding the user's lock.
   * @param row - The account, ready.
   */
  async defaultIfNone(
    tx: Tx,
    row: Pick<AgentAccountRow, 'id' | 'user_id' | 'agent'>,
  ): Promise<void> {
    if ((await this.defaultRow(tx, row.user_id, row.agent)) !== undefined) return;
    await tx
      .updateTable('agent_accounts')
      .set({ is_default: true, updated_at: sql<Date>`now()` })
      .where('id', '=', row.id)
      .where('removing', '=', false)
      .execute();
  }

  /**
   * The default label of an agent's CLI sign-in account.
   *
   * @param agent - The agent.
   * @returns The label.
   */
  static cliLoginLabel(agent: 'claude-code' | 'codex'): string {
    return DEFAULT_LABELS[agent].cli_login;
  }

  private defaultRow(
    db: DbOrTx,
    userId: string,
    agent: AgentAccountAgent,
    provider: AgentKeyProvider | null = null,
  ): Promise<AgentAccountRow | undefined> {
    return db
      .selectFrom('agent_accounts')
      .selectAll()
      .where('user_id', '=', userId)
      .where('agent', '=', agent)
      .where('provider', 'is not distinct from', provider)
      .where('is_default', '=', true)
      .executeTakeFirst();
  }

  private async clearDefault(
    tx: Tx,
    userId: string,
    agent: AgentAccountAgent,
    provider?: AgentKeyProvider | null,
  ): Promise<void> {
    const update = tx
      .updateTable('agent_accounts')
      .set({ is_default: false, updated_at: sql<Date>`now()` })
      .where('user_id', '=', userId)
      .where('agent', '=', agent)
      .where('is_default', '=', true);
    await (
      provider === undefined ? update : update.where('provider', 'is not distinct from', provider)
    ).execute();
  }

  /**
   * Makes the newest usable account of the agent the default, if there is one.
   *
   * @param tx - Transaction holding the user's lock.
   * @param userId - The user.
   * @param agent - The agent.
   * @param provider - The removed default’s provider.
   */
  private async promoteDefault(
    tx: Tx,
    userId: string,
    agent: AgentAccountAgent,
    provider: AgentKeyProvider | null,
  ): Promise<void> {
    const candidates = await tx
      .selectFrom('agent_accounts')
      .selectAll()
      .where('user_id', '=', userId)
      .where('agent', '=', agent)
      .where('provider', 'is not distinct from', provider)
      .where('removing', '=', false)
      .orderBy('created_at', 'desc')
      .execute();
    const next = candidates.find(
      (row) => accountStatus(row, this.config.environmentKeys) === 'ready',
    );
    if (next === undefined) return;
    await tx
      .updateTable('agent_accounts')
      .set({ is_default: true, updated_at: sql<Date>`now()` })
      .where('id', '=', next.id)
      .execute();
  }

  private sourceOf(
    agent: AgentAccountAgent,
    row: AgentAccountRow | undefined,
  ): AgentCredentialSource {
    if (row !== undefined && accountStatus(row, this.config.environmentKeys) === 'ready')
      return 'account';
    const { claudeCodeOauthToken, anthropicApiKey, openaiApiKey } = this.config.agentCredentials;
    if (agent === 'codex') return openaiApiKey === null ? 'in_session_sign_in' : 'environment';
    if (agent === 'claude-code')
      return claudeCodeOauthToken === null && anthropicApiKey === null ? 'none' : 'environment';
    if (usesModelProvider(agent) && (anthropicApiKey !== null || openaiApiKey !== null))
      return 'environment';
    return 'none';
  }

  private summary(
    agent: AgentAccountAgent,
    rows: readonly AgentAccountRow[],
  ): AgentAccountsAgentSummary {
    const row = rows.find((candidate) => candidate.agent === agent && candidate.is_default);
    return { agent, defaultAccountId: row?.id ?? null, source: this.sourceOf(agent, row) };
  }

  private view(row: AgentAccountRow): AgentAccount {
    return {
      id: row.id,
      agent: row.agent,
      kind: row.kind,
      ...(row.provider === null ? {} : { provider: row.provider }),
      label: row.label,
      hint: row.hint,
      status: accountStatus(row, this.config.environmentKeys),
      isDefault: row.is_default,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      lastSignInAt: row.last_sign_in_at?.toISOString() ?? null,
    };
  }
}
