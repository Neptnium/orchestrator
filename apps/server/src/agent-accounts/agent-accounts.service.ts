import { randomUUID } from 'node:crypto';
import { type HttpException, Inject, Injectable } from '@nestjs/common';
import {
  ACTIVE_AGENT_LOGIN_STATUSES,
  agentAccountUsesGateway,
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
  type AgentAccountMemberUsage,
  type AgentAccountOptions,
  type AgentAccountPolicy,
  type AgentAccountSharing,
  type AuditAction,
  type AgentAccountsAgentSummary,
  type AgentAccountsList,
  type AgentAccountStatus,
  type AgentCredentialSource,
  type AgentLogin,
  classifyAgentSecret,
  maskAgentSecret,
  type SetDefaultAgentAccountRequest,
} from '@app/protocol';
import { sql } from 'kysely';
import { insertAuditEvent } from '../audit/audit-record.js';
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
import {
  type AgentAccountScope,
  accountScope,
  lockAccountPolicy,
  lockActiveAgentAccount,
  lockAgentAccountRemoval,
  mayShareAgentAccount,
  resolveAgentAccount,
  usableAgentAccounts,
} from './agent-account-access.js';
import {
  environmentAgentCredentialsInUse,
  importEnvironmentAgentAccounts,
  isEnvironmentAgentAccount,
} from './environment-accounts.js';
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

/** Maximum stored accounts of every kind per personal or organization owner. */
const ACCOUNT_LIMITS = { personal: 50, organization: 200 } as const;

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
   * @param scope - Organization and member for this operation. Defaults to the member’s current organization.
   * @param organizationOwned - Whether the account belongs to the organization.
   * @returns `AgentAccountsList`; never a secret.
   */
  async list(
    userId: string,
    scope?: AgentAccountScope,
    organizationOwned = false,
  ): Promise<AgentAccountsList> {
    const { organizationId } = scope ?? (await accountScope(this.db, userId));
    // Before the accounts are read: see `environmentAgentCredentialsInUse`.
    const environment = await environmentAgentCredentialsInUse(this.db, this.config);
    let accounts = this.db.selectFrom('agent_accounts').selectAll().where('removing', '=', false);
    accounts = organizationOwned
      ? accounts
          .where('user_id', 'is', null)
          .where('organization_id', '=', this.organizationId(organizationId))
      : accounts.where('user_id', '=', userId);
    const rows = await accounts.orderBy('created_at').orderBy('id').execute();
    const available = await usableAgentAccounts(this.db, { userId, organizationId });
    const defaults = available.filter((row) => row.is_default);
    const logins =
      rows.length === 0
        ? []
        : await this.db
            .selectFrom('agent_logins')
            .selectAll()
            .where('user_id', '=', userId)
            .where('model_probe', '=', false)
            .where(
              'account_id',
              'in',
              rows.map((row) => row.id),
            )
            .where('status', 'in', ACTIVE_AGENT_LOGIN_STATUSES)
            .orderBy('created_at')
            .execute();
    const reports =
      rows.length === 0
        ? []
        : await this.db
            .selectFrom('agent_account_model_catalogs')
            .select(['account_id', 'fetched_at'])
            .where(
              'account_id',
              'in',
              rows.map(({ id }) => id),
            )
            .execute();
    const fetched = new Map(reports.map((report) => [report.account_id, report.fetched_at]));
    return {
      accounts: rows.map((row) => {
        const time = fetched.get(row.id);
        return {
          ...this.view(
            row,
            defaults.some((entry) => entry.id === row.id),
          ),
          ...(time == null ? {} : { modelsFetchedAt: time.toISOString() }),
        };
      }),
      agents: AGENT_ACCOUNT_AGENTS.map((agent) => this.summary(agent, defaults, environment)),
      logins: logins.map((row): AgentLogin => agentLoginView(row, this.config.sandbox.agentsImage)),
      encryptionAvailable: this.encryptionAvailable,
    };
  }

  /**
   * Lists accounts a member can choose, without credential hints or sign-in emails.
   * @param scope - Member and organization.
   * @returns Account choices and the member's defaults.
   */
  async options(scope: AgentAccountScope): Promise<AgentAccountOptions> {
    return {
      accounts: (await usableAgentAccounts(this.db, scope)).map((row) => ({
        ...this.view(row, row.is_default, false),
        hint: null,
        source:
          row.user_id === null
            ? 'organization'
            : row.user_id === scope.userId
              ? 'personal'
              : 'shared',
      })),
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
   * @param scope - Organization and member for this operation. Defaults to the member’s current organization.
   * @param organizationOwned - Whether the account belongs to the organization.
   * @returns The account, masked.
   * @throws HttpException `invalid_secret`, `encryption_key_missing` or
   *   `limit_reached`.
   */
  async add(
    userId: string,
    request: AddAgentAccountRequest,
    scope?: AgentAccountScope,
    organizationOwned = false,
  ): Promise<AgentAccount> {
    scope ??= await accountScope(this.db, userId);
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
    const key = this.config.environmentKeys.current;
    if (key === null) {
      throw agentAccountError(
        'encryption_key_missing',
        'The server has no ORCH_ENVIRONMENT_KEY, so it cannot store a key or token',
      );
    }
    const id = randomUUID();
    const sealed = sealFor('agent_account', key, accountData(id), value);
    const ownerScope = scope;
    const result = await this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, ownerScope.organizationId, true);
      await this.lockUser(tx, userId);
      if (organizationOwned)
        await this.requireShareable(tx, ownerScope, { agent: request.agent, kind: format.kind });
      await this.requireAccountCapacity(
        tx,
        { userId, organizationId: ownerScope.organizationId },
        organizationOwned,
      );
      const makeDefault =
        !organizationOwned &&
        (request.makeDefault === true ||
          (await this.preference(tx, userId, request.agent, provider)) === undefined);
      const row = await tx
        .insertInto('agent_accounts')
        .values({
          id,
          user_id: organizationOwned ? null : userId,
          organization_id: organizationOwned
            ? this.organizationId(ownerScope.organizationId)
            : null,
          agent: request.agent,
          kind: format.kind,
          label,
          provider,
          sealed: sealed.sealed,
          key_id: sealed.keyId,
          hint: maskAgentSecret(format, value),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (makeDefault) await this.writeDefault(tx, userId, request.agent, id, provider);
      if (organizationOwned) {
        await this.audit(tx, ownerScope, 'agent_account.create', id, {
          agent: row.agent,
          kind: row.kind,
        });
      }
      return this.view(row, makeDefault);
    });
    registerSecretForRedaction(value);
    this.logger.info('agent account added', {
      userId,
      accountId: id,
      agent: result.agent,
      kind: result.kind,
    });
    return result;
  }

  /**
   * Removes an account.
   *
   * @remarks
   * A pasted secret's row is deleted at once. A `cli_login` account is
   * marked as being removed: its running sign-in is cancelled, and the
   * sign-ins' background work deletes its volume (once no container uses it)
   * and then the row. Members who chose this default get their newest ready
   * personal account of the same agent, when one exists.
   *
   * @param userId - The logged-in user.
   * @param accountId - The account.
   * @param scope - Organization and member for this operation. Defaults to the member’s current organization.
   * @param organizationOwned - Whether the account belongs to the organization.
   * @throws HttpException `not_found`.
   */
  async remove(
    userId: string,
    accountId: string,
    scope?: AgentAccountScope,
    organizationOwned = false,
  ): Promise<void> {
    const ownerScope = scope ?? (await accountScope(this.db, userId));
    await this.db.transaction().execute(async (tx) => {
      // Other removals may target accounts we need as replacements.
      await lockAgentAccountRemoval(tx);
      await lockAccountPolicy(tx, ownerScope.organizationId, true);
      await this.lockUser(tx, userId);
      const row = await this.managed(tx, ownerScope, accountId, organizationOwned);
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
      }
      await tx
        .updateTable('agent_accounts')
        .set({ removing: true, updated_at: sql<Date>`now()` })
        .where('id', '=', row.id)
        .execute();
      await this.replaceRemovedDefaults(tx, row);
      if (row.kind === 'cli_login') {
        await tx.deleteFrom('agent_account_defaults').where('account_id', '=', row.id).execute();
      } else {
        await tx.deleteFrom('agent_accounts').where('id', '=', row.id).execute();
      }
      await tx
        .updateTable('agent_account_deliveries')
        .set({ revoked: true })
        .where('account_id', '=', row.id)
        .execute();
      if (scope !== undefined) await this.audit(tx, ownerScope, 'agent_account.remove', row.id);
    });
    this.logger.info('agent account removed', { userId, accountId });
  }

  /**
   * Stores or clears the user's preferred usable account.
   * @param userId - Member changing their default.
   * @param request - Agent and either the account ID or null.
   * @param scope - Organization in which the user is choosing.
   * @returns Updated personal account settings.
   */
  async setDefault(
    userId: string,
    request: SetDefaultAgentAccountRequest,
    scope?: AgentAccountScope,
  ): Promise<AgentAccountsList> {
    const ownerScope = scope ?? (await accountScope(this.db, userId));
    await this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, ownerScope.organizationId, true);
      await this.lockUser(tx, userId);
      if (request.accountId === null) {
        await tx
          .deleteFrom('agent_account_defaults')
          .where('user_id', '=', userId)
          .where('agent', '=', request.agent)
          .execute();
      } else {
        const row = await resolveAgentAccount(tx, ownerScope, request.agent, request.accountId);
        if (row === undefined || !(await lockActiveAgentAccount(tx, row.id)))
          throw agentAccountError('not_found', 'No such usable agent account');
        if (!this.ready(row)) throw agentAccountError('not_ready', 'This account is not ready');
        await this.writeDefault(tx, userId, request.agent, row.id, row.provider);
      }
      if (scope !== undefined) {
        await this.audit(tx, ownerScope, 'agent_account.default_update', request.accountId, {
          agent: request.agent,
        });
      }
    });
    return this.list(userId, ownerScope);
  }

  /**
   * Finds an account the caller manages, without opening its secret.
   * @param db - Database or transaction.
   * @param scope - Member and organization.
   * @param accountId - Account ID.
   * @param organizationOwned - The organization administration path.
   * @returns The account.
   * @throws HttpException when the account belongs to a different owner or scope.
   */
  async managed(
    db: DbOrTx,
    { userId, organizationId }: AgentAccountScope,
    accountId: string,
    organizationOwned: boolean,
  ): Promise<AgentAccountRow> {
    let query = db
      .selectFrom('agent_accounts')
      .selectAll()
      .where('id', '=', accountId)
      .where('removing', '=', false);
    query = organizationOwned
      ? query
          .where('user_id', 'is', null)
          .where('organization_id', '=', this.organizationId(organizationId))
      : query.where('user_id', '=', userId);
    const row = await query.executeTakeFirst();
    if (row === undefined) throw agentAccountError('not_found', 'No such agent account');
    return row;
  }

  /**
   * Renames an owned account.
   * @param scope - Member and organization.
   * @param accountId - Account ID.
   * @param label - New label.
   * @param organizationOwned - The organization administration path.
   */
  async rename(
    scope: AgentAccountScope,
    accountId: string,
    label: string,
    organizationOwned: boolean,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, scope.organizationId, true);
      await this.managed(tx, scope, accountId, organizationOwned);
      await tx
        .updateTable('agent_accounts')
        .set({ label, updated_at: sql<Date>`now()` })
        .where('id', '=', accountId)
        .execute();
      await this.audit(tx, scope, 'agent_account.rename', accountId);
    });
  }

  /**
   * Reads who an owned account is shared with.
   * @param scope - Member and organization.
   * @param accountId - Account ID.
   * @param organizationOwned - The organization administration path.
   * @returns The member IDs and all-members flag.
   */
  async sharing(
    scope: AgentAccountScope,
    accountId: string,
    organizationOwned: boolean,
  ): Promise<AgentAccountSharing> {
    const row = await this.managed(this.db, scope, accountId, organizationOwned);
    return this.grants(this.db, row, this.organizationId(scope.organizationId));
  }

  /**
   * Replaces share grants for an owned account, auditing each addition and removal.
   * @param scope - Member and organization.
   * @param accountId - Account ID.
   * @param input - New access settings.
   * @param organizationOwned - The organization administration path.
   * @returns Updated sharing settings.
   */
  async setSharing(
    scope: AgentAccountScope,
    accountId: string,
    input: AgentAccountSharing,
    organizationOwned: boolean,
  ): Promise<AgentAccountSharing> {
    const organizationId = scope.organizationId;
    if (organizationId === null)
      throw apiError(403, 'An organization is required to share accounts');
    if (!organizationOwned && input.everyone)
      throw apiError(400, 'Personal accounts can be shared with selected members');
    const memberIds = [...new Set(input.memberIds.map((id) => id.toLowerCase()))];
    return this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, organizationId, true);
      const row = await this.managed(tx, scope, accountId, organizationOwned);
      if (!(await lockActiveAgentAccount(tx, accountId)))
        throw agentAccountError('not_found', 'No such agent account');
      const previous = await this.grants(tx, row, organizationId);
      const added = memberIds.filter((id) => !previous.memberIds.includes(id));
      const removed = previous.memberIds.filter((id) => !memberIds.includes(id));
      if ((input.everyone && !previous.everyone) || added.length > 0) {
        await this.requireShareable(tx, scope, row);
      }
      if (memberIds.length > 0) {
        const members = await tx
          .selectFrom('organization_members')
          .select('user_id')
          .where('organization_id', '=', organizationId)
          .where('user_id', 'in', memberIds)
          .forKeyShare()
          .execute();
        if (members.length !== memberIds.length || memberIds.includes(row.user_id ?? ''))
          throw apiError(400, 'Choose current organization members other than the account owner');
      }
      if (added.length === 0 && removed.length === 0 && input.everyone === previous.everyone)
        return previous;
      if (input.everyone !== previous.everyone) {
        await tx
          .updateTable('agent_accounts')
          .set({ available_to_all: input.everyone })
          .where('id', '=', accountId)
          .execute();
      }
      if (removed.length > 0) {
        await tx
          .deleteFrom('agent_account_grants')
          .where('account_id', '=', accountId)
          .where('organization_id', '=', organizationId)
          .where('user_id', 'in', removed)
          .execute();
      }
      if (added.length > 0) {
        await tx
          .insertInto('agent_account_grants')
          .values(
            added.map((id) => ({
              account_id: accountId,
              organization_id: organizationId,
              user_id: id,
            })),
          )
          .execute();
      }
      if (
        !agentAccountUsesGateway(row) &&
        !input.everyone &&
        (previous.everyone || removed.length > 0)
      ) {
        const affected = tx
          .selectFrom('sessions')
          .select('id')
          .where('agent_account_organization_id', '=', organizationId);
        let revoke = tx
          .updateTable('agent_account_deliveries')
          .set({ revoked: true })
          .where('account_id', '=', accountId)
          .where('session_id', 'in', affected);
        if (row.user_id !== null) revoke = revoke.where('user_id', '!=', row.user_id);
        if (previous.everyone) {
          if (memberIds.length > 0) revoke = revoke.where('user_id', 'not in', memberIds);
        } else {
          revoke = revoke.where('user_id', 'in', removed);
        }
        await revoke.execute();
      }
      for (const id of removed)
        await this.audit(tx, scope, 'agent_account.revoke', accountId, { memberId: id });
      for (const id of added)
        await this.audit(tx, scope, 'agent_account.grant', accountId, { memberId: id });
      if (input.everyone !== previous.everyone)
        await this.audit(
          tx,
          scope,
          input.everyone ? 'agent_account.grant' : 'agent_account.revoke',
          accountId,
          { everyone: true },
        );
      return { everyone: input.everyone, memberIds };
    });
  }

  /**
   * Reads the organization setting governing sandbox credential sharing.
   * @param db - Database or transaction.
   * @param scope - Member and organization.
   * @returns The organization's current setting.
   */
  async policy(db: DbOrTx, scope: AgentAccountScope): Promise<AgentAccountPolicy> {
    const org =
      scope.organizationId === null
        ? undefined
        : await db
            .selectFrom('organizations')
            .select('allow_sandbox_account_sharing')
            .where('id', '=', scope.organizationId)
            .executeTakeFirst();
    return { allowSandboxSharing: org?.allow_sandbox_account_sharing === true };
  }

  /**
   * Changes the organization policy, applying it to existing grants.
   * @param scope - Administrator and organization.
   * @param settings - New policy.
   * @returns Current policy.
   */
  async setPolicy(
    scope: AgentAccountScope,
    settings: AgentAccountPolicy,
  ): Promise<AgentAccountPolicy> {
    await this.db.transaction().execute(async (tx) => {
      await lockAccountPolicy(tx, scope.organizationId, true);
      await tx
        .updateTable('organizations')
        .set({ allow_sandbox_account_sharing: settings.allowSandboxSharing })
        .where('id', '=', this.organizationId(scope.organizationId))
        .execute();
      if (!settings.allowSandboxSharing) {
        await sql`
          update agent_account_deliveries d set revoked = true
          from agent_accounts a, sessions s
          where a.id = d.account_id and s.id = d.session_id
            and s.agent_account_organization_id = ${scope.organizationId}
            and a.user_id is distinct from d.user_id
        `.execute(tx);
      }
      await this.audit(tx, scope, 'agent_account.policy', scope.organizationId, { ...settings });
    });
    return settings;
  }

  /**
   * Checks the policy before extending access to a shared credential.
   * @param db - Database or transaction.
   * @param scope - Account's organization.
   * @param account - Agent and credential kind.
   * @throws HttpException when sandbox sharing is disabled.
   */
  async requireShareable(
    db: DbOrTx,
    scope: AgentAccountScope,
    account: Pick<AgentAccountRow, 'agent' | 'kind'>,
  ): Promise<void> {
    if (!mayShareAgentAccount(account, (await this.policy(db, scope)).allowSandboxSharing))
      throw apiError(403, 'Sandbox credential sharing is disabled for this organization');
  }

  /**
   * Reads model usage of an owned account, grouped by the member who used it.
   * @param scope - Member and organization.
   * @param accountId - Account ID.
   * @param organizationOwned - The organization administration path.
   * @returns Usage totals by member.
   */
  async usage(
    scope: AgentAccountScope,
    accountId: string,
    organizationOwned: boolean,
  ): Promise<AgentAccountMemberUsage[]> {
    await this.managed(this.db, scope, accountId, organizationOwned);
    const result = await sql<AgentAccountMemberUsage>`
      with turn_usage as (
        select user_id, count(*)::float8 as turns, sum(input_tokens) as input, sum(output_tokens) as output
        from agent_account_turn_usage where account_id = ${accountId} group by user_id
      ), gateway_usage as (
        select user_id, sum(input_tokens) as input, sum(output_tokens) as output
        from usage_model_requests where account_id = ${accountId} group by user_id
      )
      select u.id as "userId", u.email, coalesce(t.turns, 0) as turns,
        coalesce(g.input, t.input, 0)::float8 as "inputTokens",
        coalesce(g.output, t.output, 0)::float8 as "outputTokens"
      from turn_usage t full join gateway_usage g using (user_id)
      join users u on u.id = coalesce(t.user_id, g.user_id)
      order by u.email
    `.execute(this.db);
    return result.rows;
  }

  /**
   * Writes an account audit action alongside its mutation.
   * @param tx - Operation transaction.
   * @param scope - Member and organization.
   * @param action - Account action.
   * @param id - Target ID.
   * @param metadata - Public audit details.
   */
  async audit(
    tx: Tx,
    scope: AgentAccountScope,
    action: AuditAction,
    id: string | null,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await insertAuditEvent(tx, {
      action,
      actor: { kind: 'user', userId: scope.userId, label: null },
      target: { kind: 'agent_account', id },
      outcome: 'success',
      organizationId: scope.organizationId,
      ...(metadata === undefined ? {} : { metadata }),
    });
  }

  private organizationId(id: string | null): string {
    if (id === null) throw apiError(404, 'No such organization');
    return id;
  }

  private async grants(
    db: DbOrTx,
    row: AgentAccountRow,
    organizationId: string,
  ): Promise<AgentAccountSharing> {
    const grants = await db
      .selectFrom('agent_account_grants')
      .select('user_id')
      .where('account_id', '=', row.id)
      .where('organization_id', '=', organizationId)
      .orderBy('user_id')
      .execute();
    return { everyone: row.available_to_all, memberIds: grants.map(({ user_id }) => user_id) };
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
    const environment = await environmentAgentCredentialsInUse(db, this.config);
    const row = await resolveAgentAccount(db, await accountScope(db, userId), agent);
    return this.sourceOf(agent, row, environment);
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
    await this.importEnvironmentCredentials();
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
   * Imports the agent credentials of the server's environment as
   * organization accounts, once ({@link importEnvironmentAgentAccounts}).
   * A failure never stops the start: it is logged, the variables keep
   * working, and the next start tries again.
   */
  private async importEnvironmentCredentials(): Promise<void> {
    try {
      await importEnvironmentAgentAccounts({
        db: this.db,
        config: this.config,
        logger: this.logger,
        seal: (accountId, value) => {
          const key = this.config.environmentKeys.current;
          if (key === null) throw new Error('No encryption key');
          return sealFor('agent_account', key, accountData(accountId), value);
        },
      });
    } catch (error) {
      this.logger.warn(
        'agent credentials of the environment could not be imported; the variables keep working and the next start tries again',
        { error: error instanceof Error ? error.message : String(error) },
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
   * Checks capacity before creating a stored account of any kind.
   * @param tx - Transaction holding the user's lock or the organization policy write lock.
   * @param scope - User and organization under which the account is added.
   * @param organizationOwned - Whether to count organization accounts.
   * @throws HttpException `limit_reached` when the owner has no capacity.
   */
  async requireAccountCapacity(
    tx: Tx,
    scope: AgentAccountScope,
    organizationOwned: boolean,
  ): Promise<void> {
    const owner = organizationOwned ? 'organization' : 'personal';
    const limit = ACCOUNT_LIMITS[owner];
    const accounts = tx.selectFrom('agent_accounts').select('id').limit(limit);
    const owned = organizationOwned
      ? accounts.where('organization_id', '=', this.organizationId(scope.organizationId))
      : accounts.where('user_id', '=', scope.userId);
    if ((await owned.execute()).length === limit) {
      throw agentAccountError(
        'limit_reached',
        `The limit is ${String(limit)} ${owner} agent accounts. Remove an account before adding another.`,
      );
    }
  }

  /**
   * Makes a personal account the default if the user hasn't set one.
   * @param tx - Transaction holding the user's lock.
   * @param row - The account that completed sign-in.
   */
  async defaultIfNone(
    tx: Tx,
    row: Pick<AgentAccountRow, 'id' | 'user_id' | 'agent'>,
  ): Promise<void> {
    if (row.user_id === null || (await this.preference(tx, row.user_id, row.agent)) !== undefined)
      return;
    await this.writeDefault(tx, row.user_id, row.agent, row.id);
  }

  /**
   * The default label of an agent's CLI sign-in account.
   * @param agent - The agent.
   * @returns The label.
   */
  static cliLoginLabel(agent: 'claude-code' | 'codex'): string {
    return DEFAULT_LABELS[agent].cli_login;
  }

  /**
   * Whether the account's stored credential is ready.
   * @param row - The account.
   * @returns Whether its sign-in completed or its encryption key is available.
   */
  ready(row: AgentAccountRow): boolean {
    return accountStatus(row, this.config.environmentKeys) === 'ready';
  }

  /**
   * Restores personal defaults before deleting an account marked as removing.
   * @param tx - Transaction holding the account removal lock.
   * @param removed - Retiring account.
   */
  async replaceRemovedDefaults(
    tx: Tx,
    removed: Pick<AgentAccountRow, 'id' | 'agent'>,
  ): Promise<void> {
    const candidates = await tx
      .selectFrom('agent_account_defaults as preference')
      .innerJoin('agent_accounts as account', 'account.user_id', 'preference.user_id')
      .selectAll('account')
      .select('preference.user_id as member_id')
      .where('preference.account_id', '=', removed.id)
      .where('preference.agent', '=', removed.agent)
      .where('account.agent', '=', removed.agent)
      .whereRef('account.provider', 'is not distinct from', 'preference.provider')
      .where('account.removing', '=', false)
      .orderBy('account.created_at')
      .orderBy('account.id')
      .execute();
    const defaults = new Map(
      candidates.filter((row) => this.ready(row)).map((row) => [row.member_id, row.id]),
    );
    for (const [memberId, accountId] of defaults) {
      await tx
        .updateTable('agent_account_defaults')
        .set({ account_id: accountId })
        .where('user_id', '=', memberId)
        .where('agent', '=', removed.agent)
        .where('account_id', '=', removed.id)
        .execute();
    }
  }

  private async preference(
    db: DbOrTx,
    userId: string,
    agent: AgentAccountAgent,
    provider: AgentKeyProvider | null = null,
  ): Promise<string | undefined> {
    const row = await db
      .selectFrom('agent_account_defaults')
      .select('account_id')
      .where('user_id', '=', userId)
      .where('agent', '=', agent)
      .where('provider', 'is not distinct from', provider)
      .executeTakeFirst();
    return row?.account_id;
  }

  private async writeDefault(
    tx: Tx,
    userId: string,
    agent: AgentAccountAgent,
    accountId: string,
    provider: AgentKeyProvider | null = null,
  ): Promise<void> {
    await tx
      .insertInto('agent_account_defaults')
      .values({ user_id: userId, agent, provider, account_id: accountId })
      .onConflict((conflict) =>
        conflict.columns(['user_id', 'agent', 'provider']).doUpdateSet({ account_id: accountId }),
      )
      .execute();
  }

  private sourceOf(
    agent: AgentAccountAgent,
    row: AgentAccountRow | undefined,
    environment: Readonly<AppConfig['agentCredentials']>,
  ): AgentCredentialSource {
    // An account imported from the server's environment is still the
    // server's own credential for a member: nobody chose it.
    if (row !== undefined && accountStatus(row, this.config.environmentKeys) === 'ready')
      return isEnvironmentAgentAccount(row.id) ? 'environment' : 'account';
    const { claudeCodeOauthToken, anthropicApiKey, openaiApiKey } = environment;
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
    environment: Readonly<AppConfig['agentCredentials']>,
  ): AgentAccountsAgentSummary {
    const row = rows.find((candidate) => candidate.agent === agent);
    const chosen = row === undefined || isEnvironmentAgentAccount(row.id) ? null : row.id;
    return { agent, defaultAccountId: chosen, source: this.sourceOf(agent, row, environment) };
  }

  private view(row: AgentAccountRow, isDefault: boolean, includeEmail = true): AgentAccount {
    return {
      id: row.id,
      agent: row.agent,
      kind: row.kind,
      ...(row.provider === null ? {} : { provider: row.provider }),
      label: row.label,
      ...(includeEmail && row.kind === 'cli_login' && row.signed_in && row.email !== null
        ? { email: row.email }
        : {}),
      hint: row.hint,
      status: accountStatus(row, this.config.environmentKeys),
      isDefault,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      lastSignInAt: row.last_sign_in_at?.toISOString() ?? null,
    };
  }
}
