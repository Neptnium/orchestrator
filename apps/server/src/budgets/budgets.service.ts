import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  type BudgetLimits,
  type BudgetRates,
  type BudgetScope,
  type BudgetUsage,
  type BudgetTarget,
  type BudgetUsageQuery,
  type Me,
  type UpdateBudget,
  type UsageInsights,
  type UsageInsightsQuery,
  type UsageLimitStatus,
  DEFAULT_BUDGET_SOFT_PERCENT,
  DEFAULT_USAGE_TIME_ZONE,
} from '@app/protocol';
import { sql } from 'kysely';
import { type AuditOrigin, userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  organizationActor,
  requireAction,
  resourceId,
} from '../organizations/organization-access.js';
import { lockOrganization } from '../organizations/organizations.service.js';
import { sessionMembership } from '../organizations/resource-membership.js';
import {
  activeBudgetUsage,
  budgetLimitStates,
  budgetSubject,
  budgetTenant,
  budgetWindows,
  estimatedCost,
  lockBudget,
  type StoredBudget,
  windowUsage,
} from './budget-accounting.js';
import { usageTrends } from './usage-forecast.js';
import { usageInsights } from './usage-insights.js';
import {
  accountPlans,
  breakdownOutput,
  hasUsageFilter,
  usageBreakdown,
} from './usage-breakdown.js';

const unlimited: BudgetLimits = {
  monthlyTokens: null,
  monthlyUsd: null,
  dailyTokens: null,
  dailyUsd: null,
  softPercent: DEFAULT_BUDGET_SOFT_PERCENT,
  concurrentSessions: null,
  concurrentSandboxes: null,
};

/** Reads organization usage and manages its limits. */
@Injectable()
export class BudgetsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Reads usage and editable targets for one organization.
   *
   * @remarks
   * The default report (grouped by scope, unfiltered) reads the materialized
   * rollups that budgets enforce. Filters and the model and account groupings
   * are computed from the retained sources ({@link usageBreakdown}). Both need
   * `budgets.read`: members who may not read the organization's usage get 403
   * whatever the grouping.
   *
   * @param user - Authenticated organization administrator.
   * @param organizationId - Tenant to report.
   * @param query - Reporting month, granularity, grouping and filters.
   * @param options - `facets: false` skips the filter choices (CSV export), so
   *   the unfiltered scope report reads only the rollups.
   * @returns Usage rows and policy settings.
   */
  async report(
    user: Me,
    organizationId: string,
    query: BudgetUsageQuery,
    options: { facets: boolean } = { facets: true },
  ): Promise<BudgetUsage> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        requireAction(await organizationActor(tx, organizationId, user), 'budgets.read');
        const policies = await storedBudgets(tx, organizationId);
        const rates =
          policies.find(({ scope }) => scope === 'organization')?.settings.rates ?? null;
        const timeZone = reportTimeZone(policies);
        const output = breakdownOutput(query, options.facets);
        const computed =
          output === null
            ? { rows: [], breakdown: [], facets: { models: [], accounts: [] } }
            : await usageBreakdown(tx, organizationId, query, rates, output, options.facets);
        const rows =
          query.groupBy !== 'scope'
            ? []
            : hasUsageFilter(query)
              ? computed.rows
              : await rolledUpUsage(tx, organizationId, query, rates);
        const plans =
          query.groupBy === 'account'
            ? await accountPlans(tx, organizationId, user.id, [
                ...new Set(computed.breakdown.flatMap(({ accountId }) => accountId ?? [])),
              ])
            : [];
        return {
          rates,
          timeZone,
          groupBy: query.groupBy,
          rows,
          breakdown: computed.breakdown,
          plans,
          facets: computed.facets,
          targets: await editableTargets(tx, organizationId, policies, rates),
        };
      });
  }

  /**
   * Reads the organization usage insights: totals, chart, breakdowns and limits.
   *
   * @remarks
   * Aggregates `usage_facts` in SQL over the range in the organization's
   * report time zone ({@link usageInsights}). Needs `budgets.read`.
   *
   * @param user - Authenticated organization administrator.
   * @param organizationId - Tenant to report.
   * @param query - Range, stacking and filters.
   * @returns The insights and the editable limits.
   */
  async insights(
    user: Me,
    organizationId: string,
    query: UsageInsightsQuery,
  ): Promise<UsageInsights> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        requireAction(await organizationActor(tx, organizationId, user), 'budgets.read');
        const policies = await storedBudgets(tx, organizationId);
        const rates =
          policies.find(({ scope }) => scope === 'organization')?.settings.rates ?? null;
        const timeZone = reportTimeZone(policies);
        const insights = await usageInsights(tx, organizationId, query, rates, timeZone, user.id);
        return {
          ...insights,
          targets: await editableTargets(tx, organizationId, policies, rates),
        };
      });
  }

  /**
   * Lists the limits at or past their warning threshold for a session's next turn.
   *
   * @remarks
   * The route guard already checked that the caller may read the session;
   * readers through a share link only, who cannot prompt, get an empty list.
   *
   * @param user - Authenticated session reader.
   * @param sessionId - Session whose next turn the limits apply to.
   * @returns The warned and exceeded limits, exceeded first.
   */
  async limitStatus(user: Me, sessionId: string): Promise<UsageLimitStatus> {
    sessionId = resourceId(sessionId);
    const member = await this.db
      .selectFrom('sessions')
      .select('id')
      .where('id', '=', sessionId)
      .where(sessionMembership(user.id))
      .executeTakeFirst();
    if (member === undefined) return { limits: [] };
    const subject = await budgetSubject(this.db, sessionId);
    const tenant = subject === undefined ? null : await budgetTenant(this.db, subject);
    if (subject === undefined || tenant === null) return { limits: [] };
    const states = await budgetLimitStates(
      this.db,
      tenant.organizationId,
      { ...subject, accountId: tenant.accountId },
      tenant.accountOnly,
    );
    return {
      limits: states
        .filter(({ soft, hard }) => soft || hard)
        .sort((a, b) => Number(b.hard) - Number(a.hard))
        .map((state) => ({
          scope: state.scope,
          label: state.scope === 'member' && state.scopeId === user.id ? 'you' : state.label,
          window: state.window,
          unit: state.unit,
          used: state.used,
          limit: String(state.limit),
          percent: Math.round(state.percent * 10) / 10,
          exceeded: state.hard,
          resetsAt: state.resetsAt,
        })),
    };
  }

  /**
   * Replaces one scope's settings and audits the committed change.
   * @param user - Authenticated organization administrator.
   * @param organizationId - Tenant whose settings change.
   * @param scope - Target category.
   * @param id - Tenant, project, member or agent account id.
   * @param input - New settings.
   * @param origin - Request's audit origin.
   */
  async update(
    user: Me,
    organizationId: string,
    scope: BudgetScope,
    id: string,
    input: UpdateBudget,
    origin: AuditOrigin,
  ): Promise<void> {
    organizationId = resourceId(organizationId);
    id = resourceId(id);
    await this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, organizationId);
      requireAction(await organizationActor(tx, organizationId, user), 'budgets.manage');
      await lockBudgetTarget(tx, organizationId, scope, id);
      if (scope === 'project' && input.concurrentSessions !== null) {
        throw new BadRequestException(
          'Session quotas are available for the organization and its members',
        );
      }
      if (
        scope === 'agent_account' &&
        (input.concurrentSessions !== null || input.concurrentSandboxes !== null)
      ) {
        throw new BadRequestException('Agent accounts take token and USD limits only');
      }
      if (scope !== 'organization' && input.rates !== undefined) {
        throw new BadRequestException('USD rates are set for the organization');
      }
      if (scope !== 'organization' && input.timeZone !== undefined) {
        throw new BadRequestException('The report time zone is set for the organization');
      }
      if (input.timeZone !== undefined && !(await knownTimeZone(tx, input.timeZone))) {
        throw new BadRequestException('Unknown time zone');
      }
      await lockBudget(tx, organizationId);
      const policies = await storedBudgets(tx, organizationId);
      const org = policies.find((policy) => policy.scope === 'organization');
      const rates =
        scope === 'organization' && input.rates !== undefined
          ? input.rates
          : (org?.settings.rates ?? null);
      const usesUsd = (limits: Partial<BudgetLimits>) =>
        limits.monthlyUsd != null || limits.dailyUsd != null;
      if (
        rates === null &&
        (usesUsd(input) ||
          policies.some(
            (policy) =>
              (policy.scope !== scope || policy.scope_id !== id) && usesUsd(policy.settings),
          ))
      ) {
        throw new BadRequestException(
          'Set USD rates before enabling a USD budget, and remove USD budgets before clearing the rates',
        );
      }
      const timeZone =
        scope === 'organization' ? (input.timeZone ?? org?.settings.timeZone) : undefined;
      const settings =
        scope === 'organization'
          ? { ...input, rates, ...(timeZone === undefined ? {} : { timeZone }) }
          : input;
      await sql`
        insert into budget_limits
          (organization_id, scope, scope_id, project_id, member_id, account_id, settings)
        values (${organizationId}, ${scope}, ${id}, ${scope === 'project' ? id : null},
          ${scope === 'member' ? id : null}, ${scope === 'agent_account' ? id : null},
          ${JSON.stringify(settings)}::jsonb)
        on conflict (organization_id, scope, scope_id) do update set settings = excluded.settings
      `.execute(tx);
      await this.audit.recordIn(tx, {
        action: 'budget.update',
        actor: userActor(user),
        target: {
          kind:
            scope === 'project'
              ? 'project'
              : scope === 'member'
                ? 'user'
                : scope === 'agent_account'
                  ? 'agent_account'
                  : 'organization',
          id,
        },
        outcome: 'success',
        organizationId,
        origin,
        metadata: {
          scope,
          monthlyUnits: input.monthlyTokens,
          monthlyUsd: input.monthlyUsd,
          dailyUnits: input.dailyTokens,
          dailyUsd: input.dailyUsd,
          softPercent: input.softPercent,
          concurrentSessions: input.concurrentSessions,
          concurrentSandboxes: input.concurrentSandboxes,
          ...(scope === 'organization'
            ? {
                inputUsd: rates?.inputUsd ?? null,
                outputUsd: rates?.outputUsd ?? null,
                timeZone: timeZone ?? DEFAULT_USAGE_TIME_ZONE,
              }
            : {}),
        },
      });
    });
  }
}

async function rolledUpUsage(
  db: DbOrTx,
  organizationId: string,
  query: BudgetUsageQuery,
  rates: BudgetRates | null,
): Promise<BudgetUsage['rows']> {
  const { rows } = await sql<BudgetUsage['rows'][number]>`
    select r.start_date::text as date, r.scope, r.scope_id as id,
      case r.scope when 'organization' then org.name
        when 'project' then p.name else u.email end as label,
      r.input_tokens::text as "inputTokens", r.output_tokens::text as "outputTokens",
      r.turns::text, r.requests::text, ${estimatedCost(rates)} as "estimatedUsd"
    from budget_usage_rollups r
    join organizations org on org.id = r.organization_id
    left join projects p on r.scope = 'project' and p.id = r.scope_id
      and p.organization_id = r.organization_id
    left join organization_members m on r.scope = 'member' and m.user_id = r.scope_id
      and m.organization_id = r.organization_id
    left join users u on u.id = m.user_id
    where r.organization_id = ${organizationId} and r.period = ${query.period}
      and r.start_date >= ${query.month + '-01'}::date
      and r.start_date < ${query.month + '-01'}::date + interval '1 month'
    order by case r.scope when 'organization' then 0 when 'project' then 1 else 2 end,
      r.start_date, label, r.scope_id
  `.execute(db);
  return rows;
}

async function storedBudgets(db: DbOrTx, organizationId: string): Promise<StoredBudget[]> {
  const { rows } = await sql<StoredBudget>`
    select scope, scope_id, settings from budget_limits where organization_id = ${organizationId}
  `.execute(db);
  return rows;
}

async function budgetTargets(db: DbOrTx, organizationId: string) {
  const { rows } = await sql<{ scope: BudgetScope; id: string; label: string }>`
    select 'organization' as scope, id, name as label from organizations where id = ${organizationId}
    union all
    select 'project', id, name from projects where organization_id = ${organizationId}
    union all
    select 'member', u.id, u.email from organization_members m
    join users u on u.id = m.user_id where m.organization_id = ${organizationId}
    union all
    select 'agent_account', a.id, a.label from agent_accounts a
    where ${accountOfOrganization(organizationId)}
    order by scope desc, label, id
  `.execute(db);
  return rows;
}

async function lockBudgetTarget(
  tx: Tx,
  organizationId: string,
  scope: BudgetScope,
  id: string,
): Promise<void> {
  const found =
    scope === 'organization'
      ? id === organizationId
      : scope === 'project'
        ? await tx
            .selectFrom('projects')
            .select('id')
            .where('id', '=', id)
            .where('organization_id', '=', organizationId)
            .forKeyShare()
            .executeTakeFirst()
        : scope === 'member'
          ? await tx
              .selectFrom('organization_members')
              .select('user_id')
              .where('user_id', '=', id)
              .where('organization_id', '=', organizationId)
              .forKeyShare()
              .executeTakeFirst()
          : (
              await sql`
                select a.id from agent_accounts a
                where a.id = ${id} and ${accountOfOrganization(organizationId)}
                for key share of a
              `.execute(tx)
            ).rows[0];
  if (!found) throw new NotFoundException('Budget target not found');
}

/**
 * Selects the agent accounts an organization may limit: its own keys and the
 * connected accounts of its members, unless being removed.
 * @param organizationId - Tenant.
 * @returns SQL predicate over `agent_accounts a`.
 */
function accountOfOrganization(organizationId: string) {
  return sql<boolean>`not a.removing and (
    (a.user_id is null and a.organization_id = ${organizationId})
    or a.user_id in (
      select user_id from organization_members where organization_id = ${organizationId}
    )
  )`;
}

function reportTimeZone(policies: readonly StoredBudget[]): string {
  return (
    policies.find(({ scope }) => scope === 'organization')?.settings.timeZone ??
    DEFAULT_USAGE_TIME_ZONE
  );
}

async function knownTimeZone(db: DbOrTx, timeZone: string): Promise<boolean> {
  const { rows } = await sql<{ known: boolean }>`
    select exists (select 1 from pg_timezone_names where name = ${timeZone}) as known
  `.execute(db);
  return rows[0]?.known === true;
}

/**
 * Picks the limits of stored settings, defaulting fields saved before they existed.
 * @param settings - Stored settings, or undefined for a scope without limits.
 * @returns The limits, without the organization's rates and time zone.
 */
function limitsOf(settings: StoredBudget['settings'] | undefined): BudgetLimits {
  if (settings === undefined) return unlimited;
  return {
    monthlyTokens: settings.monthlyTokens ?? null,
    monthlyUsd: settings.monthlyUsd ?? null,
    dailyTokens: settings.dailyTokens ?? null,
    dailyUsd: settings.dailyUsd ?? null,
    softPercent: settings.softPercent,
    concurrentSessions: settings.concurrentSessions ?? null,
    concurrentSandboxes: settings.concurrentSandboxes ?? null,
  };
}

/**
 * Lists every editable scope with its limits, live counters and window usage.
 * @param db - The report's transaction.
 * @param organizationId - Tenant.
 * @param policies - Stored limits.
 * @param rates - Organization rates, or null.
 * @returns Targets for the organization, its projects, members and agent accounts.
 */
async function editableTargets(
  db: DbOrTx,
  organizationId: string,
  policies: readonly StoredBudget[],
  rates: BudgetRates | null,
): Promise<BudgetTarget[]> {
  const active = await activeBudgetUsage(db, organizationId);
  const targets = await budgetTargets(db, organizationId);
  const windows = await budgetWindows(db);
  const usage = await windowUsage(db, organizationId, rates, windows);
  const { trends } = await usageTrends(db, organizationId, rates);
  const zero = rates === null ? null : '0';
  return targets.map(({ scope, id, label }) => {
    const counts =
      scope === 'organization'
        ? active
        : scope === 'member'
          ? active.filter(({ user_id }) => user_id === id)
          : scope === 'project'
            ? active.filter(({ project_id }) => project_id === id)
            : [];
    const used = usage.get(`${scope}/${id}`);
    const trend = trends.get(`${scope}/${id}`);
    return {
      scope,
      id,
      label,
      limits: limitsOf(
        policies.find((policy) => policy.scope === scope && policy.scope_id === id)?.settings,
      ),
      activeSessions: counts.reduce((total, row) => total + row.sessions, 0),
      activeSandboxes: counts.reduce((total, row) => total + row.sandboxes, 0),
      windows: {
        dayTokens: used?.dayTokens ?? '0',
        dayUsd: used?.dayUsd ?? zero,
        monthTokens: used?.monthTokens ?? '0',
        monthUsd: used?.monthUsd ?? zero,
        dayResetsAt: windows.dayResetsAt,
        monthResetsAt: windows.monthResetsAt,
        forecastTokens: trend?.forecastTokens ?? '0',
        forecastUsd: trend?.forecastUsd ?? zero,
        dailyAverageTokens: trend?.dailyAverageTokens ?? '0',
        spike: trend?.spike ?? false,
      },
    };
  });
}
