import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  type BudgetLimits,
  type BudgetRates,
  type BudgetScope,
  type BudgetUsage,
  type BudgetUsageQuery,
  type Me,
  type UpdateBudget,
  DEFAULT_BUDGET_SOFT_PERCENT,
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
import {
  activeBudgetUsage,
  estimatedCost,
  lockBudget,
  type StoredBudget,
} from './budget-accounting.js';
import {
  accountPlans,
  breakdownOutput,
  hasUsageFilter,
  usageBreakdown,
} from './usage-breakdown.js';

const unlimited: BudgetLimits = {
  monthlyTokens: null,
  monthlyUsd: null,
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
        const active = await activeBudgetUsage(tx, organizationId);
        const targets = await budgetTargets(tx, organizationId);
        return {
          rates,
          groupBy: query.groupBy,
          rows,
          breakdown: computed.breakdown,
          plans,
          facets: computed.facets,
          targets: targets.map(({ scope, id, label }) => {
            const counts =
              scope === 'organization'
                ? active
                : scope === 'member'
                  ? active.filter(({ user_id }) => user_id === id)
                  : active.filter(({ project_id }) => project_id === id);
            const stored = policies.find(
              (policy) => policy.scope === scope && policy.scope_id === id,
            )?.settings;
            const { rates: _rates, ...limits } = stored ?? { ...unlimited, rates: undefined };
            return {
              scope,
              id,
              label,
              limits,
              activeSessions: counts.reduce((total, row) => total + row.sessions, 0),
              activeSandboxes: counts.reduce((total, row) => total + row.sandboxes, 0),
            };
          }),
        };
      });
  }

  /**
   * Replaces one scope's settings and audits the committed change.
   * @param user - Authenticated organization administrator.
   * @param organizationId - Tenant whose settings change.
   * @param scope - Target category.
   * @param id - Tenant, project or member id.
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
      if (scope !== 'organization' && input.rates !== undefined) {
        throw new BadRequestException('USD rates are set for the organization');
      }
      await lockBudget(tx, organizationId);
      const policies = await storedBudgets(tx, organizationId);
      const org = policies.find((policy) => policy.scope === 'organization');
      const rates =
        scope === 'organization' && input.rates !== undefined
          ? input.rates
          : (org?.settings.rates ?? null);
      if (
        rates === null &&
        (input.monthlyUsd !== null ||
          policies.some(
            (policy) =>
              (policy.scope !== scope || policy.scope_id !== id) &&
              policy.settings.monthlyUsd !== null,
          ))
      ) {
        throw new BadRequestException(
          'Set USD rates before enabling a USD budget, and remove USD budgets before clearing the rates',
        );
      }
      const settings = scope === 'organization' ? { ...input, rates } : input;
      await sql`
        insert into budget_limits (organization_id, scope, scope_id, project_id, member_id, settings)
        values (${organizationId}, ${scope}, ${id}, ${scope === 'project' ? id : null},
          ${scope === 'member' ? id : null}, ${JSON.stringify(settings)}::jsonb)
        on conflict (organization_id, scope, scope_id) do update set settings = excluded.settings
      `.execute(tx);
      await this.audit.recordIn(tx, {
        action: 'budget.update',
        actor: userActor(user),
        target: {
          kind: scope === 'project' ? 'project' : scope === 'member' ? 'user' : 'organization',
          id,
        },
        outcome: 'success',
        organizationId,
        origin,
        metadata: {
          scope,
          monthlyUnits: input.monthlyTokens,
          monthlyUsd: input.monthlyUsd,
          softPercent: input.softPercent,
          concurrentSessions: input.concurrentSessions,
          concurrentSandboxes: input.concurrentSandboxes,
          ...(scope === 'organization'
            ? { inputUsd: rates?.inputUsd ?? null, outputUsd: rates?.outputUsd ?? null }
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
        : await tx
            .selectFrom('organization_members')
            .select('user_id')
            .where('user_id', '=', id)
            .where('organization_id', '=', organizationId)
            .forKeyShare()
            .executeTakeFirst();
  if (!found) throw new NotFoundException('Budget target not found');
}
