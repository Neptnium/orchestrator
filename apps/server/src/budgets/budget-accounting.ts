import {
  type AgentDriverId,
  AgentDriverIdSchema,
  type BudgetRates,
  MODEL_GATEWAY_API_OF_DRIVER,
  type BudgetScope,
  type PolicyLayers,
  type SandboxStatus,
  type SessionEvent,
  TERMINAL_SANDBOX_STATUSES,
  TERMINAL_SESSION_STATUSES,
  type UpdateBudget,
} from '@app/protocol';
import { type RawBuilder, sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import type { DbOrTx, Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { assertAgentsAllowed } from '../kill-switch/kill-switch-admission.js';
import { readInstallationSettings } from '../settings/installation-settings-store.js';
import { readModelRouting } from '../model-gateway/model-routing-settings.js';
import { addUsageFact } from '../usage/usage-facts.js';

/** The persisted tenant, project and payer for one session's usage. */
export interface BudgetSubject {
  organizationId: string | null;
  projectId: string | null;
  userId: string;
  /**
   * Agent account the next turn bills; when undefined, read from `sessionId`.
   * The gateway passes the account of the credential it resolved.
   */
  accountId?: string | null;
  /**
   * True when `accountId` is the session's saved selection (from
   * {@link budgetSubject}): enforcement then checks whether the active model
   * route still bills it.
   */
  accountFromSelection?: boolean;
  /** Session whose account selection names the billed agent account. */
  sessionId?: string;
  /**
   * Organization owning the billed agent account when it is an organization
   * key; with `accountId`, read from `sessionId` when undefined. Sessions
   * without a project organization are counted and limited under it, for
   * agent account limits only.
   */
  accountOrganizationId?: string | null;
}

/** Token and source counts accepted for one UTC accounting date. */
export interface DailyUsage {
  inputTokens: string;
  outputTokens: string;
  turns: number;
  requests: number;
}

/**
 * Reads the accounting identities before acting on a session.
 * @param db - Connection or transaction.
 * @param sessionId - Persisted session.
 * @returns The accounting identities, or undefined if the session has gone.
 */
export async function budgetSubject(
  db: DbOrTx,
  sessionId: string,
): Promise<BudgetSubject | undefined> {
  const row = await db
    .selectFrom('sessions as s')
    .leftJoin('projects as p', 'p.id', 's.project_id')
    .select([
      'p.organization_id as organizationId',
      's.project_id as projectId',
      's.owner_id as userId',
      's.agent_account_id',
      's.agent_account_selected_by',
    ])
    .where('s.id', '=', sessionId)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const accountId = turnAccountId({
    agent_account_id: row.agent_account_id,
    agent_account_selected_by: row.agent_account_selected_by,
    owner_id: row.userId,
  });
  return {
    // The project's organization, also the model routing scope. A standalone
    // chat's budget organization depends on who pays: see budgetTenant.
    organizationId: row.organizationId,
    projectId: row.projectId,
    userId: row.userId,
    sessionId,
    accountId,
    accountFromSelection: true,
    accountOrganizationId: await keyOrganization(db, accountId),
  };
}

/**
 * The organization whose budgets a standalone chat spends: the one it was
 * started in, when the account that pays is a key of that organization. A
 * chat on a personal account, or on the server's credentials, spends none.
 * @param db - Connection or transaction.
 * @param subject - Session, its project and the paying account.
 * @param payer - The account that pays (after routing), or null for the server.
 * @returns The organization, or null.
 */
async function standaloneBudgetOrganization(
  db: DbOrTx,
  subject: Pick<BudgetSubject, 'sessionId' | 'projectId'>,
  payer: string | null,
): Promise<string | null> {
  if (subject.sessionId === undefined || subject.projectId !== null || payer === null) return null;
  const keyOrganizationId = await keyOrganization(db, payer);
  if (keyOrganizationId === null) return null;
  const session = await db
    .selectFrom('sessions')
    .select('agent_account_organization_id')
    .where('id', '=', subject.sessionId)
    .where('project_id', 'is', null)
    .executeTakeFirst();
  return session?.agent_account_organization_id === keyOrganizationId ? keyOrganizationId : null;
}

/**
 * Reads the organization that owns an organization key.
 * @param db - Connection or transaction.
 * @param accountId - Billed agent account, or null.
 * @returns The key's organization, or null for a personal account or none.
 */
export async function keyOrganization(
  db: DbOrTx,
  accountId: string | null,
): Promise<string | null> {
  if (accountId === null) return null;
  const account = await db
    .selectFrom('agent_accounts')
    .select(['organization_id', 'user_id'])
    .where('id', '=', accountId)
    .executeTakeFirst();
  return account?.user_id === null ? (account.organization_id ?? null) : null;
}

/**
 * Names the agent account a session's next turn bills.
 *
 * @remarks
 * The saved selection (the `agent_account_turn_usage` rule), unless the
 * active route bills the server. A route to an operator credential (a
 * credential alias, a cloud provider) sends the agent through the model
 * gateway on the server's credential whatever account is saved, an API key
 * or a subscription (the credential grant of a woken sandbox does the same).
 * With no route, a subscription is billed directly; an API key is billed
 * while the route is the built-in vendor upstream with the agent's key.
 *
 * @param db - Connection or transaction.
 * @param subject - Payer, with the session and its project organization.
 * @returns The billed account, or null for the server's credentials.
 */
async function billedAccount(db: DbOrTx, subject: BudgetSubject): Promise<string | null> {
  if (subject.sessionId === undefined) return subject.accountId ?? null;
  const session = await db
    .selectFrom('sessions as s')
    .leftJoin('agent_accounts as a', 'a.id', 's.agent_account_id')
    .select([
      's.agent_account_id',
      's.agent_account_selected_by',
      's.owner_id',
      's.driver',
      'a.kind',
      'a.provider',
    ])
    .where('s.id', '=', subject.sessionId)
    .executeTakeFirst();
  if (session === undefined) return null;
  const saved = turnAccountId(session);
  if (saved === null) return saved;
  const api =
    session.provider ??
    (AgentDriverIdSchema.safeParse(session.driver).success
      ? MODEL_GATEWAY_API_OF_DRIVER[session.driver as AgentDriverId]
      : null);
  if (api === null) return saved;
  const { upstream } = (await readModelRouting(db, subject.organizationId)).select(api);
  return upstream === null || ('baseUrl' in upstream && upstream.credentialAlias === undefined)
    ? saved
    : null;
}

/** Where a subject's limits are read: the organization and the billed account. */
export interface BudgetTenant {
  organizationId: string;
  accountId: string | null;
  /**
   * True when the session has no project organization: only the limits of
   * the organization key it bills apply.
   */
  accountOnly: boolean;
}

/**
 * Resolves the organization whose limits apply to a subject's next turn.
 *
 * @remarks
 * Sessions use their organization and every scope: a project session its
 * project's, a standalone chat that pays (after routing) with a key of the
 * organization it was started in that organization's. Other sessions
 * without one that bill an organization key fall back to the key's
 * organization, for that key's limits only; a standalone chat on a personal
 * account is never limited by an organization's budgets.
 *
 * @param db - Connection or transaction.
 * @param subject - Payer, with the account or the session to read it from.
 * @returns The tenant, or null when no organization's limits apply.
 */
export async function budgetTenant(
  db: DbOrTx,
  subject: BudgetSubject,
): Promise<BudgetTenant | null> {
  let accountId = subject.accountId;
  let accountOrganizationId = subject.accountOrganizationId;
  if (accountId === undefined || subject.accountFromSelection === true) {
    const billed = await billedAccount(db, subject);
    if (billed !== accountId) accountOrganizationId = undefined;
    accountId = billed;
  }
  if (subject.organizationId !== null) {
    return { organizationId: subject.organizationId, accountId, accountOnly: false };
  }
  const standalone = await standaloneBudgetOrganization(db, subject, accountId);
  if (standalone !== null) return { organizationId: standalone, accountId, accountOnly: false };
  accountOrganizationId ??= await keyOrganization(db, accountId);
  return accountOrganizationId === null
    ? null
    : { organizationId: accountOrganizationId, accountId, accountOnly: true };
}

/**
 * Serializes policy changes, enforcement and usage writes for one organization.
 * @param tx - The transaction that acts on the check or writes the usage.
 * @param organizationId - Tenant whose accounting is changing.
 */
export async function lockBudget(tx: Tx, organizationId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${'orch.budget:' + organizationId}, 0))`.execute(
    tx,
  );
}

/**
 * Applies already-deduplicated usage in the same transaction as its source.
 * @param tx - Transaction writing the source event or request.
 * @param subject - Persisted accounting identities.
 * @param usage - Tokens and source counts.
 */
export async function addBudgetUsage(
  tx: Tx,
  subject: BudgetSubject,
  usage: DailyUsage,
): Promise<void> {
  const { projectId, userId } = subject;
  // A standalone chat's usage counts in its organization when it pays with
  // one of that organization's keys (the account the caller says paid).
  const organizationId =
    subject.organizationId ??
    (await standaloneBudgetOrganization(
      tx,
      subject,
      subject.accountId === undefined || subject.accountFromSelection === true
        ? await billedAccount(tx, subject)
        : subject.accountId,
    ));
  if (organizationId !== null) await lockBudget(tx, organizationId);
  await sql`
    with recorded as (
      insert into budget_usage_daily
        (day, organization_id, project_id, user_id, input_tokens, output_tokens, turns, requests)
      values (
        (clock_timestamp() at time zone 'UTC')::date, ${organizationId}, ${projectId}, ${userId},
        ${usage.inputTokens}::numeric, ${usage.outputTokens}::numeric, ${usage.turns}, ${usage.requests}
      )
      on conflict (organization_id, day, project_id, user_id) do update set
        input_tokens = budget_usage_daily.input_tokens + excluded.input_tokens,
        output_tokens = budget_usage_daily.output_tokens + excluded.output_tokens,
        turns = budget_usage_daily.turns + excluded.turns,
        requests = budget_usage_daily.requests + excluded.requests
      returning day, organization_id
    )
    insert into budget_usage_pending (month, organization_id)
    select date_trunc('month', day::timestamp)::date, organization_id from recorded
    on conflict (month, organization_id) do update set month = excluded.month
  `.execute(tx);
}

/**
 * Counts completed runner turns, using the gateway's readings for relayed turns.
 * @param tx - Event ingest transaction.
 * @param session - The locked session for these events.
 * @param turns - Only completed events newly inserted into the event log.
 */
export async function recordBudgetTurns(
  tx: Tx,
  session: SessionRow,
  turns: readonly Extract<SessionEvent, { type: 'turn.completed' }>[],
): Promise<void> {
  if (turns.length === 0) return;
  const subject = await budgetSubject(tx, session.id);
  if (subject === undefined) return;
  const legacyGateway =
    session.sandbox_id !== null &&
    turns.some(({ payload }) => payload.usageSource === undefined) &&
    (await tx
      .selectFrom('model_gateway_tokens')
      .select('session_id')
      .where('session_id', '=', session.id)
      .where('sandbox_id', '=', session.sandbox_id)
      .executeTakeFirst()) !== undefined;
  let inputTokens = 0n;
  let outputTokens = 0n;
  for (const { payload } of turns) {
    if (
      payload.usage === null ||
      payload.usageSource === 'gateway' ||
      (payload.usageSource === undefined && legacyGateway)
    )
      continue;
    inputTokens += BigInt(payload.usage.inputTokens);
    outputTokens += BigInt(payload.usage.outputTokens);
  }
  const factOrganization = subject.organizationId ?? subject.accountOrganizationId ?? null;
  if (factOrganization !== null) {
    await addUsageFact(tx, {
      source: 'turn',
      organizationId: factOrganization,
      projectId: subject.projectId,
      userId: subject.userId,
      sessionId: session.id,
      accountId: turnAccountId(session),
      driver: session.driver,
      model: session.model,
      inputTokens,
      outputTokens,
      cacheReadTokens: 0n,
      cacheWriteTokens: 0n,
      turns: turns.length,
      requests: 0,
    });
  }
  await addBudgetUsage(tx, subject, {
    inputTokens: String(inputTokens),
    outputTokens: String(outputTokens),
    turns: turns.length,
    requests: 0,
  });
}

/**
 * Names the agent account a session's turns are billed to, the rule of
 * `agent_account_turn_usage`: the selected account, when the owner chose it.
 * @param session - Session columns of the account selection.
 * @returns The account, or null for the server's environment.
 */
export function turnAccountId(
  session: Pick<SessionRow, 'agent_account_id' | 'agent_account_selected_by' | 'owner_id'>,
): string | null {
  return session.agent_account_selected_by === session.owner_id ? session.agent_account_id : null;
}

/** A stored budget identified by its scope and payer, project or agent account. */
export interface StoredBudget {
  scope: BudgetScope;
  scope_id: string;
  settings: UpdateBudget;
}

/** Order in which scopes are checked and listed. */
const SCOPE_ORDER: Readonly<Record<BudgetScope, number>> = {
  organization: 0,
  project: 1,
  member: 2,
  agent_account: 3,
};

/** Usage of one scope in the current UTC day and month, exact decimal strings. */
export interface WindowUsage {
  dayTokens: string;
  dayUsd: string | null;
  monthTokens: string;
  monthUsd: string | null;
}

/** Current UTC enforcement windows: their start and reset times. */
export interface BudgetWindows {
  /** First day of the UTC month, `YYYY-MM-DD`. */
  month: string;
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  dayResetsAt: string;
  monthResetsAt: string;
}

/** One configured limit of a scope, with its usage in its window. */
export interface BudgetLimitState {
  organizationId: string;
  scope: BudgetScope;
  scopeId: string;
  /** Project name, account label, member email or organization name. */
  label: string;
  window: 'day' | 'month';
  unit: 'tokens' | 'usd';
  used: string;
  limit: number;
  softPercent: number;
  /** Used share of the limit, in percent. */
  percent: number;
  soft: boolean;
  hard: boolean;
  resetsAt: string;
  windows: BudgetWindows;
}

/**
 * Reads the current UTC day and month and when they end.
 * @param db - Connection or transaction (its clock is the database's).
 * @returns The windows of daily and monthly limits.
 */
export async function budgetWindows(db: DbOrTx): Promise<BudgetWindows> {
  const { rows } = await sql<BudgetWindows>`
    select to_char(date_trunc('month', now), 'YYYY-MM-DD') as month,
      to_char(now, 'YYYY-MM-DD') as day,
      to_char(date_trunc('day', now) + interval '1 day', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "dayResetsAt",
      to_char(date_trunc('month', now) + interval '1 month', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
        as "monthResetsAt"
    from (select clock_timestamp() at time zone 'UTC' as now) c
  `.execute(db);
  const windows = rows[0];
  if (windows === undefined) throw new Error('Missing budget windows');
  return windows;
}

/**
 * Sums the usage counted against limits in the current UTC day and month.
 *
 * @remarks
 * Organization, project and member scopes read `budget_usage_daily`, the
 * ledger monthly budgets always used; agent accounts read `usage_facts`,
 * which knows the billed account. USD applies the organization's rates.
 *
 * @param db - Connection or transaction, holding the budget lock for admission checks.
 * @param organizationId - Tenant.
 * @param rates - Organization rates, or null (USD is then null).
 * @param windows - Current windows.
 * @param subject - When present, only the scopes that apply to it.
 * @returns Usage keyed by `scope/id`; a scope without usage is absent.
 */
export async function windowUsage(
  db: DbOrTx,
  organizationId: string,
  rates: BudgetRates | null,
  windows: BudgetWindows,
  subject?: BudgetSubject & { accountId: string | null },
): Promise<Map<string, WindowUsage>> {
  const month = sql`${windows.month}::date`;
  const day = sql`${windows.day}::date`;
  const usd = (input: RawBuilder<unknown>, output: RawBuilder<unknown>) =>
    rates === null
      ? sql`null::text`
      : sql`trim_scale((${input} * ${rates.inputUsd}::numeric + ${output} * ${rates.outputUsd}::numeric) / 1000000)::text`;
  const sums = (dayFilter: RawBuilder<unknown>) => sql`
    coalesce(sum(input_tokens + output_tokens) filter (where ${dayFilter}), 0)::text as "dayTokens",
    ${usd(
      sql`coalesce(sum(input_tokens) filter (where ${dayFilter}), 0)`,
      sql`coalesce(sum(output_tokens) filter (where ${dayFilter}), 0)`,
    )} as "dayUsd",
    coalesce(sum(input_tokens + output_tokens), 0)::text as "monthTokens",
    ${usd(sql`coalesce(sum(input_tokens), 0)`, sql`coalesce(sum(output_tokens), 0)`)} as "monthUsd"`;
  const daily = sums(sql`day = ${day}`);
  const projectOnly =
    subject === undefined ? sql`` : sql`and project_id is not distinct from ${subject.projectId}`;
  const memberOnly = subject === undefined ? sql`` : sql`and user_id = ${subject.userId}`;
  const accounts =
    subject?.accountId === null
      ? sql``
      : sql`union all
    select 'agent_account', account_id, ${sums(sql`bucket >= ${day}::timestamp at time zone 'UTC'`)}
    from usage_facts
    where organization_id = ${organizationId} and account_id is not null
      and bucket >= ${month}::timestamp at time zone 'UTC'
      ${subject === undefined ? sql`` : sql`and account_id = ${subject.accountId}`}
    group by account_id`;
  const { rows } = await sql<WindowUsage & { scope: BudgetScope; id: string }>`
    with d as (
      select * from budget_usage_daily
      where organization_id = ${organizationId} and day >= ${month}
    )
    select 'organization' as scope, ${organizationId}::uuid as id, ${daily} from d
    union all
    select 'project', project_id, ${daily} from d
    where project_id is not null ${projectOnly} group by project_id
    union all
    select 'member', user_id, ${daily} from d where true ${memberOnly} group by user_id
    ${accounts}
  `.execute(db);
  return new Map(rows.map(({ scope, id, ...usage }) => [`${scope}/${id}`, usage]));
}

/**
 * Evaluates every configured token and USD limit against its window.
 * @param db - Connection or transaction, holding the budget lock for admission checks.
 * @param organizationId - Tenant.
 * @param subject - When present, only the limits that apply to its next turn.
 * @param accountOnly - Only the agent account's limits (a session without a
 *   project organization, see {@link budgetTenant}).
 * @returns The configured limits with their usage, in check order (scope,
 *   then the monthly window before the daily one).
 */
export async function budgetLimitStates(
  db: DbOrTx,
  organizationId: string,
  subject?: BudgetSubject & { accountId: string | null },
  accountOnly = false,
): Promise<BudgetLimitState[]> {
  const { rows: limits } = await sql<StoredBudget & { label: string | null }>`
    select b.scope, b.scope_id, b.settings,
      coalesce(p.name, a.label, u.email, org.name) as label
    from budget_limits b
    join organizations org on org.id = b.organization_id
    left join projects p on b.scope = 'project' and p.id = b.scope_id
    left join agent_accounts a on b.scope = 'agent_account' and a.id = b.scope_id
    left join users u on b.scope = 'member' and u.id = b.scope_id
    where b.organization_id = ${organizationId}
      ${
        subject === undefined
          ? sql``
          : sql`and (b.scope = 'organization'
        or (b.scope = 'project' and b.scope_id = ${subject.projectId})
        or (b.scope = 'member' and b.scope_id = ${subject.userId})
        or (b.scope = 'agent_account' and b.scope_id = ${subject.accountId}))`
      }
  `.execute(db);
  const configured = limits.filter(
    ({ scope, settings }) =>
      (!accountOnly || scope === 'agent_account') &&
      [settings.monthlyTokens, settings.monthlyUsd, settings.dailyTokens, settings.dailyUsd].some(
        (value) => value != null,
      ),
  );
  if (configured.length === 0) return [];
  const rates = limits.find(({ scope }) => scope === 'organization')?.settings.rates ?? null;
  const windows = await budgetWindows(db);
  const usage = await windowUsage(db, organizationId, rates, windows, subject);
  const states: BudgetLimitState[] = [];
  configured.sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]);
  for (const { scope, scope_id, settings, label } of configured) {
    const used = usage.get(`${scope}/${scope_id}`);
    const softPercent = settings.softPercent;
    for (const [window, unit, limit] of [
      ['month', 'tokens', settings.monthlyTokens],
      ['month', 'usd', settings.monthlyUsd],
      ['day', 'tokens', settings.dailyTokens],
      ['day', 'usd', settings.dailyUsd],
    ] as const) {
      if (limit == null) continue;
      const value =
        unit === 'tokens'
          ? ((window === 'day' ? used?.dayTokens : used?.monthTokens) ?? '0')
          : window === 'day'
            ? (used?.dayUsd ?? (rates === null ? null : '0'))
            : (used?.monthUsd ?? (rates === null ? null : '0'));
      // A USD limit without rates cannot be measured; updates refuse that state.
      if (value === null) continue;
      const exact = unit === 'tokens';
      const hard = exact ? BigInt(value) >= BigInt(limit) : Number(value) >= limit;
      const soft = exact
        ? BigInt(value) * 100n >= BigInt(limit) * BigInt(softPercent)
        : Number(value) * 100 >= limit * softPercent;
      states.push({
        organizationId,
        scope,
        scopeId: scope_id,
        label: label ?? scope_id,
        window,
        unit,
        used: value,
        limit,
        softPercent,
        percent: (Number(value) / limit) * 100,
        soft,
        hard,
        resetsAt: window === 'day' ? windows.dayResetsAt : windows.monthResetsAt,
        windows,
      });
    }
  }
  return states;
}

/** A prompt or request cannot start because an applicable limit was reached. */
export interface BudgetRefusal {
  code: 'budget_exhausted';
  scope: BudgetScope;
  /** Project, member, agent account or organization whose limit was reached. */
  scopeId: string;
  /** Name of the scope for the message. */
  label: string;
  window: 'day' | 'month';
  unit: 'tokens' | 'usd';
  limit: number;
  /** When the window ends (UTC). */
  resetsAt: string;
}

/**
 * Reads the current limits under the lock that serializes admission and accounting.
 * @param tx - Admission transaction.
 * @param subject - Persisted payer and tenant, and the session or account it bills.
 * @returns The refusal, or null when the subject has budget available.
 */
export async function findBudgetRefusal(
  tx: Tx,
  subject: BudgetSubject,
): Promise<BudgetRefusal | null> {
  const tenant = await budgetTenant(tx, subject);
  if (tenant === null) return null;
  await lockBudget(tx, tenant.organizationId);
  const states = await budgetLimitStates(
    tx,
    tenant.organizationId,
    { ...subject, accountId: tenant.accountId },
    tenant.accountOnly,
  );
  const reached = states.find(({ hard }) => hard);
  if (reached === undefined) return null;
  return {
    code: 'budget_exhausted',
    scope: reached.scope,
    scopeId: reached.scopeId,
    label: reached.label,
    window: reached.window,
    unit: reached.unit,
    limit: reached.limit,
    resetsAt: reached.resetsAt,
  };
}

const SCOPE_NAMES: Readonly<Record<BudgetScope, string>> = {
  organization: 'organization',
  project: 'project',
  member: 'member',
  agent_account: 'agent account',
};

/**
 * Writes the sentence that names a reached limit, its scope and its reset.
 * @param refusal - The reached limit.
 * @returns The sentence, for example: The agent account "Shared key" daily
 *   token limit (1,000,000) has been reached. It resets at 2026-12-20 00:00 UTC.
 */
export function budgetRefusalMessage(refusal: BudgetRefusal): string {
  return limitSentence(refusal, `"${refusal.label}" `);
}

function limitSentence(
  refusal: Pick<BudgetRefusal, 'scope' | 'window' | 'unit' | 'limit' | 'resetsAt'>,
  name: string,
): string {
  const amount =
    refusal.unit === 'usd'
      ? `$${refusal.limit.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
      : refusal.limit.toLocaleString('en-US');
  const reset = refusal.resetsAt.replace('T', ' ').replace(/:\d\dZ$/, ' UTC');
  return (
    `The ${SCOPE_NAMES[refusal.scope]} ${name}` +
    `${refusal.window === 'day' ? 'daily' : 'monthly'} ` +
    `${refusal.unit === 'usd' ? 'estimated cost' : 'token'} limit (${amount}) has been reached. ` +
    `It resets at ${reset}.`
  );
}

/**
 * Writes the refusal sentence without the scope's name, for callers that may
 * not own the billed account or know the project (the model gateway's agent).
 * @param response - Response body of a {@link budgetRefusalError}.
 * @returns For example: The agent account daily token limit (1,000) has been
 *   reached. It resets at 2026-12-20 00:00 UTC. Null when the body is not a
 *   budget refusal.
 */
export function budgetRefusalNotice(response: unknown): string | null {
  if (typeof response !== 'object' || response === null) return null;
  const { scope, window, unit, limit, resetsAt } = response as Partial<BudgetRefusal>;
  if (
    scope === undefined ||
    !(scope in SCOPE_NAMES) ||
    (window !== 'day' && window !== 'month') ||
    (unit !== 'tokens' && unit !== 'usd') ||
    typeof limit !== 'number' ||
    typeof resetsAt !== 'string'
  )
    return null;
  return limitSentence({ scope, window, unit, limit, resetsAt }, '');
}

/**
 * Builds the HTTP response for a budget refusal.
 * @param refusal - The reached limit.
 * @returns The 429 response to throw, naming the limit, its scope and reset.
 */
export function budgetRefusalError(refusal: BudgetRefusal) {
  return apiError(429, budgetRefusalMessage(refusal), { ...refusal });
}

/**
 * Checks the current windows immediately before admitting a prompt or gateway request.
 * @param tx - Admission transaction.
 * @param subject - Persisted payer and tenant.
 * @throws HttpException when a limit was reached.
 */
export async function checkBudget(tx: Tx, subject: BudgetSubject): Promise<void> {
  const refusal = await findBudgetRefusal(tx, subject);
  if (refusal !== null) throw budgetRefusalError(refusal);
}

/** Sandbox states that do not occupy a capacity slot. */
export const INACTIVE_SANDBOX_STATUSES: readonly SandboxStatus[] = [
  ...TERMINAL_SANDBOX_STATUSES,
  'sleeping',
  'wake_failed',
];

/**
 * Counts sandbox reservations across the installation, using the same states as scoped quotas.
 * @param db - Connection or transaction.
 * @returns Number of active sandbox reservations.
 */
export async function countActiveSandboxes(db: DbOrTx): Promise<number> {
  const { rows } = await sql<{ count: number }>`
    select (
      (select count(*) from sandboxes where status not in (${sql.join(INACTIVE_SANDBOX_STATUSES)})) +
      (select count(*) from agent_logins where model_probe and cleaned_at is null)
    )::int as count
  `.execute(db);
  return rows[0]?.count ?? 0;
}

/**
 * Serializes every transaction that can increase sandbox usage, including personal chats.
 * @param tx - Allocation, wake or transfer transaction, before locking resource rows.
 */
export async function lockSandboxCapacity(tx: Tx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext('orch.sandbox.create'))`.execute(tx);
}

/**
 * SQL for the organization of a sandbox without one (a standalone chat's): the
 * organization its standalone sessions were started in.
 * @param sandboxId - Reference to, or value of, the sandbox's id.
 * @returns A scalar subquery, null when no session names one.
 */
export function standaloneSandboxOrganization(
  sandboxId: RawBuilder<unknown>,
): RawBuilder<string | null> {
  return sql<string | null>`(
    select s.agent_account_organization_id from sessions s
    where s.sandbox_id = ${sandboxId} and s.project_id is null
      and s.agent_account_organization_id is not null
    order by s.created_at, s.id limit 1
  )`;
}

/**
 * Resolves the organization whose kill switch and limits apply to a sandbox:
 * its own, or for a standalone chat's sandbox the organization its sessions
 * were started in.
 * @param db - Connection or transaction.
 * @param sandbox - The sandbox's id and stored organization.
 * @returns The organization, or null for a legacy sandbox without one.
 */
export async function sandboxOrganization(
  db: DbOrTx,
  sandbox: { id: string; organization_id: string | null },
): Promise<string | null> {
  if (sandbox.organization_id !== null) return sandbox.organization_id;
  const { rows } = await sql<{ organization_id: string | null }>`
    select ${standaloneSandboxOrganization(sql`${sandbox.id}::uuid`)} as organization_id
  `.execute(db);
  return rows[0]?.organization_id ?? null;
}

/**
 * Reads live concurrent usage by member and project, including stopping resources.
 * @param db - Connection or transaction.
 * @param organizationId - Tenant.
 * @returns Session and sandbox counts keyed by owner and project.
 */
export async function activeBudgetUsage(db: DbOrTx, organizationId: string) {
  const result = await sql<{
    user_id: string;
    project_id: string | null;
    sessions: number;
    sandboxes: number;
  }>`
    select user_id, project_id, sum(sessions)::int as sessions, sum(sandboxes)::int as sandboxes
    from (
      select s.owner_id as user_id, s.project_id, count(*) as sessions, 0 as sandboxes
      from sessions s left join projects p on p.id = s.project_id
      where coalesce(p.organization_id, s.agent_account_organization_id) = ${organizationId}
        and s.status not in (${sql.join(TERMINAL_SESSION_STATUSES)})
      group by s.owner_id, s.project_id
      union all
      select b.owner_id, b.project_id, 0, count(*)
      from sandboxes b
      where coalesce(b.organization_id, ${standaloneSandboxOrganization(sql.ref('b.id'))}) =
          ${organizationId}
        and b.status not in (${sql.join(INACTIVE_SANDBOX_STATUSES)})
      group by b.owner_id, b.project_id
      union all
      select l.user_id, null, 0, count(*)
      from agent_logins l
      where l.model_probe and l.cleaned_at is null and l.probe_organization_id = ${organizationId}
      group by l.user_id
    ) counts group by user_id, project_id
  `.execute(db);
  return result.rows;
}

/**
 * Checks the slots occupied by the caller's next state change: the server
 * limit (`sandboxes.maxRunning`), then the limits of Settings › Sandboxes ›
 * Running at once, counted across the installation.
 *
 * @remarks
 * Those limits moved there from the budgets and the policy (migration
 * `running-at-once`); a refusal names the limit and that page.
 * @param tx - Transaction holding the sandbox capacity lock through the write.
 * @param subject - Persisted organization, project and owner of the sandbox.
 * @param _layers - Applicable policies; no longer read (their concurrency
 *   limits moved to the settings store), kept for the callers.
 * @param maxActive - Installation-wide cap.
 * @param operation - Join consumes only a session slot, wake only a sandbox slot, and transfer only the person's usage.
 * @param active - Whether a transferred sandbox already occupies a slot.
 * @throws HttpException when an applicable quota is full.
 */
export async function checkQuotas(
  tx: Tx,
  { organizationId, projectId, userId }: BudgetSubject,
  _layers: PolicyLayers,
  maxActive: number,
  operation: 'create' | 'join' | 'wake' | 'transfer',
  active = true,
): Promise<void> {
  if (organizationId !== null) await lockBudget(tx, organizationId);
  if (operation !== 'transfer') await assertAgentsAllowed(tx, organizationId);
  const transfers = operation === 'transfer';
  const allocatesSandbox = operation !== 'join' && active;
  const opensSession = operation !== 'wake';
  if (!transfers && allocatesSandbox) {
    if ((await countActiveSandboxes(tx)) >= maxActive) {
      throw apiError(
        429,
        `Server active sandbox limit (${maxActive}) reached. Stop a session to free capacity.`,
        {
          code: 'sandbox_limit_reached',
        },
      );
    }
  }

  const limits = await readRunningLimits(tx);
  const sessionsTotal = opensSession && !transfers ? limits.sessionsTotal : null;
  const sessionsPerson = opensSession ? limits.sessionsPerPerson : null;
  const sandboxesTotal = allocatesSandbox && !transfers ? limits.runningTotal : null;
  const sandboxesPerson = allocatesSandbox ? limits.runningPerPerson : null;
  const sandboxesProject =
    allocatesSandbox && !transfers && projectId !== null ? limits.runningPerProject : null;
  // Each count runs only when its own limit applies.
  if (sessionsTotal !== null || sessionsPerson !== null) {
    // Counted across the installation: a leaf lock serializes the session
    // checks, which no capacity lock covers (a join opens a session only).
    // Sandbox admissions already hold the capacity lock.
    await sql`select pg_advisory_xact_lock(hashtext('orch.running-at-once'))`.execute(tx);
    if (sessionsTotal !== null) {
      checkRunningLimit(
        'organization',
        'session',
        await runningCounts.sessions(tx, null),
        sessionsTotal,
      );
    }
    if (sessionsPerson !== null) {
      checkRunningLimit(
        'member',
        'session',
        await runningCounts.sessions(tx, userId),
        sessionsPerson,
      );
    }
  }
  if (sandboxesTotal !== null || sandboxesPerson !== null || sandboxesProject !== null) {
    const counts = await runningCounts.sandboxes(tx, userId, projectId);
    checkRunningLimit('organization', 'sandbox', counts.total, sandboxesTotal);
    checkRunningLimit('member', 'sandbox', counts.person, sandboxesPerson);
    checkRunningLimit('project', 'sandbox', counts.project, sandboxesProject);
  }
}

/** Sandboxes running at once: in total, of one person, of one project. */
export interface RunningSandboxCounts {
  /** Every active sandbox and model probe of the installation. */
  total: number;
  /** Those the person owns. */
  person: number;
  /** Those of the project. */
  project: number;
}

/**
 * The counts behind the limits of Settings › Sandboxes › Running at once,
 * across the installation. `checkQuotas` runs each one only when its limit
 * is set; they are methods of one object so a test can watch which ran.
 */
export const runningCounts = {
  /**
   * Counts the sessions open at once (not terminal).
   *
   * @remarks
   * Without an owner it reads every session that is not terminal: no index
   * covers that filter, so it scans the table. It only runs when the total
   * session limit is set.
   * @param db - Database or transaction.
   * @param ownerId - The person, or null for every session.
   * @returns The count.
   */
  async sessions(db: DbOrTx, ownerId: string | null): Promise<number> {
    const { rows } = await sql<{ count: number }>`
      select count(*)::int as count from sessions
      where status not in (${sql.join(TERMINAL_SESSION_STATUSES)})
        ${ownerId === null ? sql`` : sql`and owner_id = ${ownerId}`}
    `.execute(db);
    return rows[0]?.count ?? 0;
  },

  /**
   * Counts the sandboxes running at once (active sandboxes and model probes):
   * in total, of one person, of one project.
   * @param db - Database or transaction.
   * @param userId - The person.
   * @param projectId - The project, or null.
   * @returns The three counts.
   */
  async sandboxes(
    db: DbOrTx,
    userId: string,
    projectId: string | null,
  ): Promise<RunningSandboxCounts> {
    const { rows } = await sql<RunningSandboxCounts>`
      select
        count(*)::int as total,
        count(*) filter (where owner_id = ${userId})::int as person,
        count(*) filter (where project_id = ${projectId})::int as project
      from (
        select owner_id, project_id from sandboxes where status not in (${sql.join(INACTIVE_SANDBOX_STATUSES)})
        union all
        select user_id, null from agent_logins where model_probe and cleaned_at is null
      ) slots
    `.execute(db);
    return rows[0] ?? { total: 0, person: 0, project: 0 };
  },
};

/** The limits of Settings › Sandboxes › Running at once; null sets none. */
export interface RunningLimits {
  /** Sandboxes running at once in total. */
  runningTotal: number | null;
  /** Sandboxes one person runs at once. */
  runningPerPerson: number | null;
  /** Sandboxes one project runs at once. */
  runningPerProject: number | null;
  /** Sessions open at once in total. */
  sessionsTotal: number | null;
  /** Sessions one person has open at once. */
  sessionsPerPerson: number | null;
}

/**
 * Reads the limits of Settings › Sandboxes › Running at once from the store.
 *
 * @remarks
 * No environment variable ever set them, so the store alone decides: a row
 * (saved on the page, or moved from the budgets and the policy by the
 * migration `running-at-once`) or the default, no limit.
 * @param db - Database or transaction for the read.
 * @returns The limits.
 */
export async function readRunningLimits(db: DbOrTx): Promise<RunningLimits> {
  const { values } = await readInstallationSettings(db);
  return {
    runningTotal: values['sandboxes.runningTotal'],
    runningPerPerson: values['sandboxes.runningPerPerson'],
    runningPerProject: values['sandboxes.runningPerProject'],
    sessionsTotal: values['sandboxes.sessionsTotal'],
    sessionsPerPerson: values['sandboxes.sessionsPerPerson'],
  };
}

const RUNNING_SCOPE_TEXT = { organization: '', member: ' per person', project: ' per project' };

function checkRunningLimit(
  scope: 'organization' | 'member' | 'project',
  resource: 'session' | 'sandbox',
  used: number,
  limit: number | null,
): void {
  if (limit === null || used < limit) return;
  const noun = resource === 'session' ? 'session' : 'sandbox';
  const plural = resource === 'session' ? 'sessions' : 'sandboxes';
  const state = resource === 'session' ? 'open at once' : 'running at once';
  throw apiError(
    429,
    `Limit reached: ${String(limit)} ${limit === 1 ? noun : plural} ${state}${RUNNING_SCOPE_TEXT[scope]}, set on Settings › Sandboxes › Running at once. Stop a session to free capacity.`,
    {
      code: 'quota_exhausted',
      scope,
      resource,
      limit,
    },
  );
}

/**
 * Calculates the blended estimated cost using the same numeric arithmetic as admission.
 * @param rates - Rates, or null when the organization does not estimate cost.
 * @returns The expression for a budget usage rollup named `r`.
 */
export function estimatedCost(rates: BudgetRates | null) {
  if (rates === null) return sql<string | null>`null`;
  return sql<string | null>`trim_scale(
    (r.input_tokens * ${rates.inputUsd}::numeric + r.output_tokens * ${rates.outputUsd}::numeric) / 1000000
  )::text`;
}
