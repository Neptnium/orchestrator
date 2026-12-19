import {
  type BudgetRates,
  type BudgetScope,
  type PolicyLayers,
  type SandboxStatus,
  type SessionEvent,
  TERMINAL_SANDBOX_STATUSES,
  TERMINAL_SESSION_STATUSES,
  type UpdateBudget,
} from '@app/protocol';
import { sql } from 'kysely';
import { apiError } from '../common/api-error.js';
import type { DbOrTx, Tx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import { assertAgentsAllowed } from '../kill-switch/kill-switch-admission.js';

/** The persisted tenant, project and payer for one session's usage. */
export interface BudgetSubject {
  organizationId: string | null;
  projectId: string | null;
  userId: string;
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
  return db
    .selectFrom('sessions as s')
    .leftJoin('projects as p', 'p.id', 's.project_id')
    .select([
      'p.organization_id as organizationId',
      's.project_id as projectId',
      's.owner_id as userId',
    ])
    .where('s.id', '=', sessionId)
    .executeTakeFirst();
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
  const { organizationId, projectId, userId } = subject;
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
  await addBudgetUsage(tx, subject, {
    inputTokens: String(inputTokens),
    outputTokens: String(outputTokens),
    turns: turns.length,
    requests: 0,
  });
}

/** A stored budget identified by its scope and payer or project. */
export interface StoredBudget {
  scope: BudgetScope;
  scope_id: string;
  settings: UpdateBudget;
}

/**
 * Lists configured budgets with their current recorded monthly usage.
 * @param db - Connection or transaction, holding the budget lock for admission checks.
 * @param organizationId - Optional organization to read.
 * @param subject - When present, only consider limits that apply to this actor and project.
 * @returns Applicable limits and their threshold states.
 */
export async function monthlyBudgetUsage(
  db: DbOrTx,
  organizationId: string | null,
  subject?: BudgetSubject,
) {
  const result = await sql<
    StoredBudget & {
      organization_id: string;
      month: string;
      hard: boolean;
      soft: boolean;
    }
  >`
    with calendar as (
      select date_trunc('month', clock_timestamp() at time zone 'UTC')::date as month
    )
    select limits.*, calendar.month::text as month,
      coalesce(usage.tokens >= limits.monthly_tokens, false) or
        coalesce(usage.usd >= limits.monthly_usd, false) as hard,
      coalesce(usage.tokens * 100 >= limits.monthly_tokens * limits.soft_percent, false) or
        coalesce(usage.usd * 100 >= limits.monthly_usd * limits.soft_percent, false) as soft
    from (
      select b.*, (b.settings->>'monthlyTokens')::numeric as monthly_tokens,
        (b.settings->>'monthlyUsd')::numeric as monthly_usd,
        (b.settings->>'softPercent')::numeric as soft_percent
      from budget_limits b
      where (b.settings->>'monthlyTokens' is not null or b.settings->>'monthlyUsd' is not null)
        ${organizationId === null ? sql`` : sql`and b.organization_id = ${organizationId}`}
        ${
          subject === undefined
            ? sql``
            : sql`and (
          b.scope = 'organization' or
          (b.scope = 'project' and b.scope_id = ${subject.projectId}) or
          (b.scope = 'member' and b.scope_id = ${subject.userId})
        )`
        }
    ) limits
    cross join calendar
    left join budget_limits org on org.organization_id = limits.organization_id and org.scope = 'organization'
    cross join lateral (
      select coalesce(sum(d.input_tokens + d.output_tokens), 0) as tokens,
        (coalesce(sum(d.input_tokens), 0) * (org.settings #>> '{rates,inputUsd}')::numeric +
         coalesce(sum(d.output_tokens), 0) * (org.settings #>> '{rates,outputUsd}')::numeric) / 1000000 as usd
      from budget_usage_daily d
      where d.organization_id = limits.organization_id and d.day >= calendar.month
        and d.day < calendar.month + interval '1 month'
        and (limits.scope = 'organization' or
          (limits.scope = 'project' and limits.scope_id = d.project_id) or
          (limits.scope = 'member' and limits.scope_id = d.user_id))
    ) usage
    order by case limits.scope when 'organization' then 0 when 'project' then 1 else 2 end
  `.execute(db);
  return result.rows;
}

/** A prompt or request cannot start because an applicable monthly limit was reached. */
export interface BudgetRefusal {
  code: 'budget_exhausted';
  scope: BudgetScope;
}

/**
 * Reads the current limit under the lock that serializes admission and accounting.
 * @param tx - Admission transaction.
 * @param subject - Persisted payer and tenant.
 * @returns The refusal, or null when the subject has budget available.
 */
export async function findBudgetRefusal(
  tx: Tx,
  subject: BudgetSubject,
): Promise<BudgetRefusal | null> {
  if (subject.organizationId === null) return null;
  await lockBudget(tx, subject.organizationId);
  const exhausted = (await monthlyBudgetUsage(tx, subject.organizationId, subject)).find(
    ({ hard }) => hard,
  );
  return exhausted === undefined ? null : { code: 'budget_exhausted', scope: exhausted.scope };
}

/**
 * Builds the HTTP response for a monthly budget refusal.
 * @param refusal - The reached budget.
 * @returns The 429 response to throw.
 */
export function budgetRefusalError(refusal: BudgetRefusal) {
  return apiError(429, `The ${refusal.scope} monthly usage budget has been reached`, {
    ...refusal,
  });
}

/**
 * Checks the current month immediately before admitting a prompt or gateway request.
 * @param tx - Admission transaction.
 * @param subject - Persisted payer and tenant.
 * @throws HttpException when a monthly limit was reached.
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
  const { count } = await db
    .selectFrom('sandboxes')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('status', 'not in', INACTIVE_SANDBOX_STATUSES)
    .executeTakeFirstOrThrow();
  return Number(count);
}

/**
 * Serializes every transaction that can increase sandbox usage, including personal chats.
 * @param tx - Allocation, wake or transfer transaction, before locking resource rows.
 */
export async function lockSandboxCapacity(tx: Tx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext('orch.sandbox.create'))`.execute(tx);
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
      from sessions s join projects p on p.id = s.project_id
      where p.organization_id = ${organizationId}
        and s.status not in (${sql.join(TERMINAL_SESSION_STATUSES)})
      group by s.owner_id, s.project_id
      union all
      select b.owner_id, b.project_id, 0, count(*)
      from sandboxes b
      where b.organization_id = ${organizationId}
        and b.status not in (${sql.join(INACTIVE_SANDBOX_STATUSES)})
      group by b.owner_id, b.project_id
    ) counts group by user_id, project_id
  `.execute(db);
  return result.rows;
}

/**
 * Checks the slots occupied by the caller's next state change.
 * @param tx - Transaction holding the sandbox capacity lock through the write.
 * @param subject - Persisted organization, project and owner of the sandbox.
 * @param layers - Applicable instance and organization policies.
 * @param maxActive - Installation-wide cap.
 * @param operation - Join consumes only a session slot, wake only a sandbox slot, and transfer only member usage.
 * @param active - Whether a transferred sandbox already occupies a slot.
 * @throws HttpException when an applicable quota is full.
 */
export async function checkQuotas(
  tx: Tx,
  { organizationId, projectId, userId }: BudgetSubject,
  layers: PolicyLayers,
  maxActive: number,
  operation: 'create' | 'join' | 'wake' | 'transfer',
  active = true,
): Promise<void> {
  if (organizationId !== null) await lockBudget(tx, organizationId);
  if (operation === 'create' || operation === 'wake') await assertAgentsAllowed(tx, organizationId);
  const transfers = operation === 'transfer';
  const allocatesSandbox = operation !== 'join' && active;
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

  const rows =
    organizationId === null
      ? []
      : (
          await sql<StoredBudget>`
        select scope, scope_id, settings from budget_limits
        where organization_id = ${organizationId} and (
          scope = 'organization' or (scope = 'member' and scope_id = ${userId})
          or (scope = 'project' and scope_id = ${projectId})
        ) and (settings->>'concurrentSessions' is not null or settings->>'concurrentSandboxes' is not null)
      `.execute(tx)
        ).rows;

  if (rows.length > 0 && organizationId !== null) {
    const usage = await activeBudgetUsage(tx, organizationId);
    for (const { scope, settings } of rows) {
      if (transfers && scope !== 'member') continue;
      const counts = usage.filter(
        (row) =>
          scope === 'organization' ||
          (scope === 'member' ? row.user_id === userId : row.project_id === projectId),
      );
      if (operation !== 'wake') {
        checkQuota(
          scope,
          'session',
          counts.reduce((total, row) => total + row.sessions, 0),
          settings.concurrentSessions,
        );
      }
      if (allocatesSandbox) {
        checkQuota(
          scope,
          'sandbox',
          counts.reduce((total, row) => total + row.sandboxes, 0),
          settings.concurrentSandboxes,
        );
      }
    }
  }

  if (!allocatesSandbox) return;
  const [instance, organization] = layers.map(({ policy }) => policy.sandboxConcurrency);
  const userLimit = lowerSandboxCap(instance?.perUser, organization?.perUser);
  const projectLimit =
    transfers || projectId === null
      ? null
      : lowerSandboxCap(instance?.perProject, organization?.perProject);
  if (userLimit === null && projectLimit === null) return;
  const {
    rows: [counts],
  } = await sql<{ member: number; project: number }>`
    select
      count(*) filter (where owner_id = ${userId})::int as member,
      count(*) filter (where project_id = ${projectId})::int as project
    from sandboxes where status not in (${sql.join(INACTIVE_SANDBOX_STATUSES)})
  `.execute(tx);
  if (counts === undefined) throw new Error('Missing active sandbox counts');
  checkQuota('member', 'sandbox', counts.member, userLimit);
  checkQuota('project', 'sandbox', counts.project, projectLimit);
}

function lowerSandboxCap(
  instanceLimit: number | undefined,
  organizationLimit: number | undefined,
): number | null {
  if (instanceLimit === undefined) return organizationLimit ?? null;
  if (organizationLimit === undefined) return instanceLimit;
  return Math.min(instanceLimit, organizationLimit);
}

function checkQuota(
  scope: BudgetScope,
  resource: 'session' | 'sandbox',
  used: number,
  limit: number | null,
): void {
  if (limit === null || used < limit) return;
  throw apiError(
    429,
    `The ${scope} concurrent ${resource} quota is full (limit ${limit}). Stop a session to free capacity.`,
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
