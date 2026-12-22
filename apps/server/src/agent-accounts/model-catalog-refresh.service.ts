import { randomUUID } from 'node:crypto';
import {
  type AgentAccountHolder,
  agentAccountHolderSentence,
  type AgentCatalogRefresh,
  type AgentModel,
  KILL_SWITCH_ERROR_CODE,
  usesModelProvider,
} from '@app/protocol';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { JobWithMetadata } from 'pg-boss';
import { checkQuotas, lockSandboxCapacity } from '../budgets/budget-accounting.js';
import { readSandboxSettings } from '../sandboxes/sandbox-settings.js';
import { apiError } from '../common/api-error.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { AgentAccountRow } from '../db/schema.js';
import { JobsService } from '../jobs/jobs.service.js';
import { assertAgentsAllowed } from '../kill-switch/kill-switch-admission.js';
import { readModelAccess } from '../model-gateway/model-routing-settings.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import {
  accountScope,
  type AgentAccountScope,
  lockAccountPolicy,
  usableAgentAccounts,
} from './agent-account-access.js';
import { agentAccountError, AgentAccountsService } from './agent-accounts.service.js';
import { AgentLoginsService } from './agent-logins.service.js';
import {
  accountHolder,
  BUSY_CATALOG_SESSION_STATUSES,
  CLI_CATALOG_MANAGEMENT_REQUIRED,
  mountsAccountHome,
  storeAccountCatalog,
} from './model-catalog.js';
import {
  fetchGeminiModels,
  fetchVendorModels,
  VendorModelCredentialRejected,
} from './vendor-models.js';

const MINUTE_MS = 60_000;
const REQUEST_STALE_MS = 5 * MINUTE_MS;
const PROBE_TTL = '2 minutes';
/** Stale accounts looked at in one scan, and refreshes it queues at most. */
const SCAN_CANDIDATES = 80;
const SCAN_BATCH = 40;
const SIGNED_OUT = 'Sign in again to refresh this account’s models.';

/**
 * The refusal of a refresh while something holds the account
 * (`AgentCatalogBusyErrorSchema`): what holds it, in a sentence and as data.
 *
 * @param holder - What holds the account, as the caller may see it.
 * @returns The 409 to throw.
 */
function accountBusy(holder: AgentAccountHolder): HttpException {
  return apiError(409, agentAccountHolderSentence(holder), { code: 'account_busy', holder });
}

/** Refreshes model lists independently of user sessions. */
@Injectable()
export class ModelCatalogRefreshService {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AgentAccountsService) private readonly accounts: AgentAccountsService,
    @Inject(AgentLoginsService) private readonly logins: AgentLoginsService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('model-catalog');
  }

  /** Registers the scheduled scan and the account refresh worker. */
  async start(): Promise<void> {
    await this.jobs.work(
      'agent_catalog.refresh',
      async (job, attempt) => {
        if ('stage' in job) await this.scan();
        else await this.run(job.accountId, job.requestId, attempt);
      },
      3,
    );
  }

  /**
   * Returns refresh state for an account available to the caller.
   * @param userId - Authenticated user.
   * @param accountId - Account to check.
   * @param organizationId - Tenant for a shared account; otherwise the current tenant.
   * @returns Refresh state without credential information.
   */
  async status(
    userId: string,
    accountId: string,
    organizationId?: string,
  ): Promise<AgentCatalogRefresh> {
    const scope = await this.scope(this.db, userId, organizationId);
    await this.authorizedAccount(this.db, scope, accountId);
    return this.state(this.db, accountId);
  }

  /**
   * Enqueues a manual account refresh, using the same reservation as the periodic scan.
   * @param userId - Authenticated user.
   * @param accountId - Account to refresh.
   * @param organizationId - Tenant for a shared account; otherwise the current tenant.
   * @returns The current refresh state.
   */
  async request(
    userId: string,
    accountId: string,
    organizationId?: string,
  ): Promise<AgentCatalogRefresh> {
    // A sign-in nobody finished, or one whose container the periodic pass has
    // not removed yet, is ended now instead of holding the account until then.
    await this.authorizedAccount(
      this.db,
      await this.scope(this.db, userId, organizationId),
      accountId,
    );
    await this.logins.release(accountId);
    return this.db.transaction().execute(async (tx) => {
      const scope = await this.scope(tx, userId, organizationId);
      await lockAccountPolicy(tx, scope.organizationId);
      const account = await this.authorizedAccount(tx, scope, accountId, true);
      return this.reserve(tx, account, scope, true);
    });
  }

  /**
   * Queues a bounded batch of accounts with stale or missing catalogs.
   *
   * @remarks
   * An account that something holds (a session at work, a container that
   * may still mount its credential volume, a sign-in) is left for a later
   * scan, and the log says what holds it. Held accounts come last in the
   * selection, so they never take the place of the ones that can refresh.
   * @returns The number of candidates considered, held accounts excluded.
   */
  async scan(): Promise<number> {
    const stale = `${this.config.modelGateway.catalogRefreshHours.toString()} hours`;
    const { rows } = await sql<{
      id: string;
      kind: AgentAccountRow['kind'];
      user_id: string;
      organization_id: string | null;
      held: boolean;
    }>`
      select account.id, account.kind, coalesce(account.user_id, manager.user_id) as user_id,
        coalesce(account.organization_id, owner.current_organization_id) as organization_id,
        (
          exists (
            select 1 from sessions s where s.agent_account_id = account.id and s.status in (${sql.join(BUSY_CATALOG_SESSION_STATUSES)})
          )
          or (account.kind = 'cli_login' and exists (
            select 1 from sandboxes b where b.agent_home_account_id = account.id and ${mountsAccountHome('b', true)}
          ))
        ) as held
      from agent_accounts account
      left join users owner on owner.id = account.user_id
      left join lateral (
        select member.user_id from organization_members member join users u on u.id = member.user_id
        where member.organization_id = account.organization_id and member.role in ('owner', 'admin')
          and u.disabled_at is null
        order by member.user_id limit 1
      ) manager on true
      left join agent_account_model_catalogs catalog on catalog.account_id = account.id
      left join agent_account_catalog_refreshes refresh on refresh.account_id = account.id
      where not account.removing and owner.disabled_at is null
        and coalesce(account.user_id, manager.user_id) is not null
        and (account.kind <> 'cli_login' or account.signed_in)
        and (
          (account.kind = 'cli_login' and catalog.probed_at is null)
          or coalesce(catalog.probed_at, catalog.fetched_at) is null
          or coalesce(catalog.probed_at, catalog.fetched_at) <= now() - ${stale}::interval
        )
        and (refresh.request_id is null or refresh.requested_at <= now() - ${stale}::interval)
        and not exists (
          select 1 from organization_kill_switches k
          where k.organization_id = coalesce(account.organization_id, owner.current_organization_id)
            and k.lifted_at is null
        )
      order by held, refresh.requested_at nulls first, catalog.fetched_at nulls first, account.id
      limit ${SCAN_CANDIDATES}
    `.execute(this.db);
    for (const { id, kind } of rows.filter(({ held }) => held)) {
      const holder = await accountHolder(this.db, { id, kind }, null);
      if (holder !== null) this.skipped(id, holder.kind);
    }
    const candidates = rows.filter(({ held }) => !held).slice(0, SCAN_BATCH);
    for (const candidate of candidates) {
      await this.db.transaction().execute(async (tx) => {
        const scope = { userId: candidate.user_id, organizationId: candidate.organization_id };
        await lockAccountPolicy(tx, scope.organizationId);
        const account = await tx
          .selectFrom('agent_accounts')
          .selectAll()
          .where('id', '=', candidate.id)
          .where('removing', '=', false)
          .forUpdate()
          .skipLocked()
          .executeTakeFirst();
        if (account !== undefined) await this.reserve(tx, account, scope, false);
      });
    }
    return candidates.length;
  }

  /**
   * Logs why the periodic refresh left an account for later.
   * @param accountId - The account.
   * @param reason - What holds it (`AGENT_ACCOUNT_HOLDER_KINDS`) or why it was refused; never a session's name.
   */
  private skipped(accountId: string, reason: string): void {
    this.logger.info('model catalog refresh skipped', { accountId, reason });
  }

  private scope(db: DbOrTx, userId: string, organizationId?: string): Promise<AgentAccountScope> {
    return organizationId === undefined
      ? accountScope(db, userId)
      : Promise.resolve({ userId, organizationId });
  }

  private async authorizedAccount(
    db: DbOrTx,
    scope: AgentAccountScope,
    accountId: string,
    lock = false,
  ): Promise<AgentAccountRow> {
    const query = db
      .selectFrom('agent_accounts')
      .selectAll()
      .where('id', '=', accountId)
      .where('removing', '=', false);
    const account = await (lock ? query.forUpdate() : query).executeTakeFirst();
    if (account === undefined) throw agentAccountError('not_found', 'No such agent account');
    if (scope.organizationId !== null) {
      const member = await db
        .selectFrom('organization_members')
        .select('role')
        .where('organization_id', '=', scope.organizationId)
        .where('user_id', '=', scope.userId)
        .executeTakeFirst();
      if (member === undefined) throw agentAccountError('not_found', 'No such agent account');
      if (
        account.organization_id === scope.organizationId &&
        ['owner', 'admin'].includes(member.role)
      )
        return account;
    }
    if (account.user_id === scope.userId) return account;
    const [available] = await usableAgentAccounts(db, scope, { id: accountId });
    if (available === undefined) throw agentAccountError('not_found', 'No such agent account');
    if (available.kind === 'cli_login') throw apiError(403, CLI_CATALOG_MANAGEMENT_REQUIRED);
    return available;
  }

  private async state(db: DbOrTx, accountId: string): Promise<AgentCatalogRefresh> {
    const row = await db
      .selectFrom('agent_accounts as account')
      .leftJoin('agent_account_model_catalogs as catalog', 'catalog.account_id', 'account.id')
      .leftJoin('agent_account_catalog_refreshes as refresh', 'refresh.account_id', 'account.id')
      .select([
        'catalog.fetched_at',
        'catalog.probed_at',
        'refresh.requested_at',
        'refresh.finished_at',
        'refresh.failure',
      ])
      .where('account.id', '=', accountId)
      .executeTakeFirst();
    const fetchedAt = row?.fetched_at?.toISOString() ?? null;
    if (row?.requested_at == null) return { state: 'idle', fetchedAt, error: null };
    if (row.finished_at === null) {
      return Date.now() - row.requested_at.getTime() < REQUEST_STALE_MS
        ? { state: 'refreshing', fetchedAt, error: null }
        : { state: 'failed', fetchedAt, error: 'The model refresh timed out. Try again.' };
    }
    const error = row.probed_at !== null && row.probed_at > row.finished_at ? null : row.failure;
    return { state: error === null ? 'idle' : 'failed', fetchedAt, error };
  }

  private async reserve(
    tx: Tx,
    account: AgentAccountRow,
    scope: AgentAccountScope,
    manual: boolean,
  ) {
    const state = await this.state(tx, account.id);
    if (state.state === 'refreshing') return state;
    const last = await tx
      .selectFrom('agent_account_catalog_refreshes')
      .select('requested_at')
      .where('account_id', '=', account.id)
      .executeTakeFirst();
    const age = Date.now() - (last?.requested_at.getTime() ?? 0);
    const organizationId = account.organization_id ?? scope.organizationId;
    try {
      await assertAgentsAllowed(tx, scope.organizationId);
      if (organizationId !== scope.organizationId) await assertAgentsAllowed(tx, organizationId);
      if (account.kind === 'cli_login' && !account.signed_in) throw apiError(409, SIGNED_OUT);
      if (age < MINUTE_MS)
        throw apiError(429, 'Wait a minute before refreshing this account again.');
      // Named to the person who asks; the periodic refresh names no session.
      const holder = await accountHolder(tx, account, manual ? scope.userId : null);
      if (holder !== null) {
        if (manual) throw accountBusy(holder);
        this.skipped(account.id, holder.kind);
        return state;
      }
    } catch (error) {
      if (manual || !(error instanceof HttpException)) throw error;
      this.skipped(account.id, error.message);
      return state;
    }
    if (!manual) {
      const maxAge = this.config.modelGateway.catalogRefreshHours * 60 * MINUTE_MS;
      const catalog = await tx
        .selectFrom('agent_account_model_catalogs')
        .select(['probed_at', 'fetched_at'])
        .where('account_id', '=', account.id)
        .executeTakeFirst();
      // A signed-in account that was never probed is due: its sign-in did not
      // ask for the versions outside the picker (see `storeAccountCatalog`).
      const lastSuccess =
        account.kind === 'cli_login'
          ? catalog?.probed_at
          : (catalog?.probed_at ?? catalog?.fetched_at);
      if (
        (lastSuccess != null && Date.now() - lastSuccess.getTime() < maxAge) ||
        (last !== undefined && age < maxAge)
      )
        return state;
    }

    const requestId = randomUUID();
    const values = {
      request_id: requestId,
      user_id: scope.userId,
      organization_id: organizationId,
      requested_at: sql<Date>`now()`,
      finished_at: null,
      failure: null,
    };
    await tx
      .insertInto('agent_account_catalog_refreshes')
      .values({ account_id: account.id, ...values })
      .onConflict((conflict) => conflict.column('account_id').doUpdateSet(values))
      .execute();
    await this.jobs.send('agent_catalog.refresh', { accountId: account.id, requestId }, { db: tx });
    return {
      state: 'refreshing',
      fetchedAt: state.fetchedAt,
      error: null,
    } satisfies AgentCatalogRefresh;
  }

  private async run(
    accountId: string,
    requestId: string,
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    const signal = await this.jobs.attemptSignal(this.db, job);
    const vendor = await this.db.transaction().execute(async (tx) => {
      // Sandbox admissions always take the capacity lock before resource locks.
      const candidate = await tx
        .selectFrom('agent_account_catalog_refreshes as refresh')
        .innerJoin('agent_accounts as account', 'account.id', 'refresh.account_id')
        .select(['refresh.user_id', 'refresh.organization_id', 'account.kind'])
        .where('refresh.request_id', '=', requestId)
        .executeTakeFirst();
      if (candidate === undefined) return;
      if (candidate.kind !== 'api_key') await lockSandboxCapacity(tx);
      await lockAccountPolicy(tx, candidate.organization_id);
      const account = await tx
        .selectFrom('agent_accounts')
        .selectAll()
        .where('id', '=', accountId)
        .where('removing', '=', false)
        .forUpdate()
        .executeTakeFirst();
      if (account === undefined) return;
      const request = await tx
        .selectFrom('agent_account_catalog_refreshes')
        .selectAll()
        .where('request_id', '=', requestId)
        .where('finished_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (request === undefined) return;
      await this.jobs.assertActive(tx, job, signal);
      // A retry after the reservation committed must leave its existing runner alone.
      const probe = await tx
        .selectFrom('agent_logins')
        .select('id')
        .where('id', '=', requestId)
        .executeTakeFirst();
      if (probe !== undefined) return;
      const scope = { userId: request.user_id, organizationId: request.organization_id };
      try {
        await this.authorizedAccount(tx, scope, accountId);
        await assertAgentsAllowed(tx, scope.organizationId);
        // The reason is stored with the refresh, which every user of the
        // account may read: it names no session.
        const holder = await accountHolder(tx, account, null);
        if (holder !== null) throw accountBusy(holder);
        if (account.kind === 'cli_login' && !account.signed_in) throw apiError(409, SIGNED_OUT);
        if (account.kind !== 'api_key') {
          const layers = await this.policies.layers(tx, scope.organizationId, true);
          await checkQuotas(
            tx,
            { ...scope, projectId: null },
            layers,
            (await readSandboxSettings(tx, this.config)).maxActive,
            'wake',
          );
        }
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        const response = error.getResponse();
        await this.finish(
          tx,
          requestId,
          typeof response === 'object' &&
            'code' in response &&
            response.code === KILL_SWITCH_ERROR_CODE
            ? 'Model refresh is paused by the organization kill switch.'
            : error.message,
        );
        return;
      }
      if (account.kind !== 'api_key') {
        await tx
          .insertInto('agent_logins')
          .values({
            id: requestId,
            user_id: scope.userId,
            account_id: accountId,
            agent: account.agent,
            status: 'starting',
            model_probe: true,
            probe_organization_id: scope.organizationId,
            expires_at: sql<Date>`now() + ${PROBE_TTL}::interval`,
          })
          .execute();
        return;
      }

      const previous = await tx
        .selectFrom('agent_account_model_catalogs')
        .select('models')
        .where('account_id', '=', accountId)
        .executeTakeFirst();
      return { account, scope, previous: previous?.models ?? [] };
    });
    if (vendor === undefined) return;

    const { account, scope, previous } = vendor;
    const provider = account.provider ?? (account.agent === 'codex' ? 'openai' : 'anthropic');
    const namespaced = usesModelProvider(account.agent);
    const providerModels = previous.flatMap((model) =>
      !namespaced
        ? [model]
        : model.id.startsWith(`${provider}/`)
          ? [{ ...model, id: model.id.slice(provider.length + 1) }]
          : [],
    );
    let models: AgentModel[] | undefined;
    let failure: string | null = null;
    try {
      await assertAgentsAllowed(this.db, scope.organizationId);
      signal.throwIfAborted();
      const key = this.accounts.openSecret(account);
      models =
        account.agent === 'gemini-cli'
          ? await fetchGeminiModels(key, signal)
          : await fetchVendorModels(
              provider,
              (await readModelAccess(this.db, this.config)).baseUrls[provider],
              key,
              providerModels,
              signal,
            );
      if (models.length === 0) failure = 'The provider did not return any usable models.';
    } catch (error) {
      failure =
        error instanceof VendorModelCredentialRejected
          ? 'The provider rejected this API key. Check the key and try again.'
          : error instanceof HttpException
            ? 'Model refresh is paused by the organization kill switch.'
            : 'The model provider could not be reached. Try again.';
    }
    await this.db.transaction().execute(async (tx) => {
      await this.jobs.assertActive(tx, job, signal);
      await lockAccountPolicy(tx, scope.organizationId);
      const current = await tx
        .selectFrom('agent_accounts')
        .select('id')
        .where('id', '=', accountId)
        .where('removing', '=', false)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) return;
      const pending = await tx
        .selectFrom('agent_account_catalog_refreshes')
        .select('request_id')
        .where('request_id', '=', requestId)
        .where('finished_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (pending === undefined) return;
      try {
        await this.authorizedAccount(tx, scope, accountId);
        await assertAgentsAllowed(tx, scope.organizationId);
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        await this.finish(tx, requestId, 'The account is no longer available for model refresh.');
        return;
      }
      if (failure === null && models !== undefined) {
        await storeAccountCatalog(
          tx,
          accountId,
          namespaced
            ? models.map((model) => ({ ...model, id: `${provider}/${model.id}` }))
            : models,
        );
      }
      await this.finish(tx, requestId, failure);
    });
  }

  private async finish(tx: Tx, requestId: string, failure: string | null): Promise<void> {
    await tx
      .updateTable('agent_account_catalog_refreshes')
      .set({ finished_at: sql<Date>`now()`, failure })
      .where('request_id', '=', requestId)
      .execute();
  }
}
