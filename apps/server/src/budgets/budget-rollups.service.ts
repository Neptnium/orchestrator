import { Inject, Injectable } from '@nestjs/common';
import { type BudgetScope, type NotificationSubject, usageAlertKey } from '@app/protocol';
import { sql } from 'kysely';
import { DATABASE, type Db } from '../db/database.js';
import { JobsService } from '../jobs/jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  type BudgetLimitState,
  budgetLimitStates,
  type StoredBudget,
} from './budget-accounting.js';
import { usageTrends } from './usage-forecast.js';

/** Materializes reports and raises notifications for monthly budgets. */
@Injectable()
export class BudgetRollups {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  /** Registers the cross-instance reporting and warning job. */
  async start(): Promise<void> {
    await this.jobs.work('usage.rollup', async () => {
      await this.refresh();
      await this.warn();
      await this.alert();
    });
  }

  /**
   * Refreshes changed organization/month buckets. Redelivery replaces the same sums.
   * @returns Number of buckets refreshed on this job pass.
   */
  async refresh(): Promise<number> {
    for (let count = 0; count < 40; count++) {
      const refreshed = await this.db.transaction().execute(async (tx) => {
        const { rows } = await sql<{ month: string; organization_id: string | null }>`
          select month::text, organization_id from budget_usage_pending
          order by month, organization_id limit 1 for update skip locked
        `.execute(tx);
        const pending = rows[0];
        if (pending === undefined) return false;
        // A writer requeues the bucket in its accounting transaction. It waits
        // for this row lock if its update arrived after we selected the bucket.
        await sql`
          delete from budget_usage_pending where month = ${pending.month}::date
            and organization_id is not distinct from ${pending.organization_id}::uuid
        `.execute(tx);
        await sql`
          insert into budget_usage_rollups
            (period, start_date, organization_id, scope, scope_id, input_tokens, output_tokens, turns, requests)
          select bucket.period, bucket.start_date, d.organization_id, target.scope, target.id,
            sum(d.input_tokens), sum(d.output_tokens), sum(d.turns), sum(d.requests)
          from budget_usage_daily d
          cross join lateral (values
            ('day', d.day), ('month', ${pending.month}::date)
          ) bucket(period, start_date)
          cross join lateral (values
            ('organization', d.organization_id), ('project', d.project_id), ('member', d.user_id)
          ) target(scope, id)
          where d.organization_id is not distinct from ${pending.organization_id}::uuid
            and d.day >= ${pending.month}::date
            and d.day < ${pending.month}::date + interval '1 month'
            and target.id is not null
          group by bucket.period, bucket.start_date, d.organization_id, target.scope, target.id
          on conflict (organization_id, period, start_date, scope, scope_id) do update set
            input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
            turns = excluded.turns, requests = excluded.requests
        `.execute(tx);
        return true;
      });
      if (!refreshed) return count;
    }
    return 40;
  }

  /**
   * Offers each breached soft threshold once per recipient, scope and window.
   *
   * @remarks
   * Monthly warnings keep their historical key (organization, scope, ID,
   * month), so the tokens and USD limits of a scope share one warning a
   * month; daily warnings add the UTC day. Recipients: the organization's
   * owners and admins, the member for a member limit, and the account's
   * owner for a personal agent account's limit.
   */
  async warn(): Promise<void> {
    const { rows: organizations } = await sql<{ organization_id: string }>`
      select distinct organization_id from budget_limits
      where settings->>'monthlyTokens' is not null or settings->>'monthlyUsd' is not null
        or settings->>'dailyTokens' is not null or settings->>'dailyUsd' is not null
      order by organization_id
    `.execute(this.db);
    for (const { organization_id: organizationId } of organizations) {
      const warned = new Map<string, BudgetLimitState>();
      for (const state of await budgetLimitStates(this.db, organizationId)) {
        if (!state.soft) continue;
        const key = JSON.stringify(
          state.window === 'month'
            ? [organizationId, state.scope, state.scopeId, state.windows.month]
            : [
                organizationId,
                state.scope,
                state.scopeId,
                state.windows.month,
                'day',
                state.windows.day,
              ],
        );
        if (!warned.has(key)) warned.set(key, state);
      }
      for (const [key, budget] of warned) await this.notify(key, budget);
    }
  }

  private async notify(key: string, budget: BudgetLimitState): Promise<void> {
    const recipients = await this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{ user_id: string; label: string; project_id: string | null }>`
        select m.user_id,
          concat_ws(' · ', org.name, coalesce(p.name, payer.email, account.label)) as label,
          p.id as project_id
        from organization_members m
        join organizations org on org.id = m.organization_id
        -- Deactivated users keep their membership row: never alert them.
        join users recipient on recipient.id = m.user_id and recipient.disabled_at is null
        left join projects p on ${budget.scope}::text = 'project'
          and p.id = ${budget.scopeId} and p.organization_id = org.id
        left join organization_members billed on ${budget.scope}::text = 'member'
          and billed.user_id = ${budget.scopeId} and billed.organization_id = org.id
        left join users payer on payer.id = billed.user_id
        left join agent_accounts account on ${budget.scope}::text = 'agent_account'
          and account.id = ${budget.scopeId}
        where m.organization_id = ${budget.organizationId}
          and (m.role in ('owner', 'admin') or
            (${budget.scope}::text = 'member' and m.user_id = ${budget.scopeId}) or
            (${budget.scope}::text = 'agent_account' and m.user_id = account.user_id))
          and not exists (
            select 1 from notification_receipts n
            where n.user_id = m.user_id and n.type = 'budget_threshold' and n.dedupe_key = ${key}
          )
        order by m.user_id for share of m
      `.execute(tx);
      const changed: string[] = [];
      for (const row of rows) {
        if (
          await this.notifications.raiseBudget(tx, {
            userId: row.user_id,
            projectId: row.project_id,
            label: row.label,
            dedupeKey: key,
            subject: {
              type: 'budget_threshold',
              scope: budget.scope,
              month: budget.windows.month.slice(0, 7),
              percent: budget.softPercent,
              ...(budget.window === 'day' ? { window: 'day', day: budget.windows.day } : {}),
            },
          })
        )
          changed.push(row.user_id);
      }
      return changed;
    });
    for (const recipient of recipients) this.notifications.signal(recipient);
  }

  /**
   * Alerts organization owners and admins about forecasts and spikes.
   *
   * @remarks
   * For each organization with usage today (UTC): a scope whose month-end
   * forecast passes its monthly token or USD limit raises `usage_forecast`
   * once per scope and month; a scope whose day is a spike raises
   * `usage_spike` once per scope and day ({@link usageTrends}). Receipts make
   * it idempotent across job runs and server instances.
   */
  async alert(): Promise<void> {
    const { rows: organizations } = await sql<{ organization_id: string }>`
      select organization_id from budget_usage_daily
      where day = (clock_timestamp() at time zone 'UTC')::date and organization_id is not null
      union
      select organization_id from usage_facts
      where bucket >= date_trunc('day', clock_timestamp() at time zone 'UTC') at time zone 'UTC'
      order by organization_id
    `.execute(this.db);
    for (const { organization_id: organizationId } of organizations) {
      const { rows: policies } = await sql<StoredBudget>`
        select scope, scope_id, settings from budget_limits where organization_id = ${organizationId}
      `.execute(this.db);
      const rates = policies.find(({ scope }) => scope === 'organization')?.settings.rates ?? null;
      const { calendar, trends } = await usageTrends(this.db, organizationId, rates);
      const month = calendar.month.slice(0, 7);
      for (const [target, trend] of trends) {
        const [scope, id] = target.split('/') as [BudgetScope, string];
        const limits = policies.find(
          (policy) => policy.scope === scope && policy.scope_id === id,
        )?.settings;
        const over =
          limits?.monthlyTokens != null && Number(trend.forecastTokens) > limits.monthlyTokens
            ? {
                forecast: `${compact.format(Number(trend.forecastTokens))} tokens`,
                limit: `${compact.format(limits.monthlyTokens)} tokens`,
              }
            : limits?.monthlyUsd != null &&
                trend.forecastUsd !== null &&
                Number(trend.forecastUsd) > limits.monthlyUsd
              ? { forecast: usd(Number(trend.forecastUsd)), limit: usd(limits.monthlyUsd) }
              : null;
        if (over !== null) {
          await this.deliver(
            organizationId,
            scope,
            id,
            usageAlertKey({ organizationId, scope, id, period: month, kind: 'forecast' }),
            { type: 'usage_forecast', scope, month, ...over },
          );
        }
        if (trend.spike) {
          await this.deliver(
            organizationId,
            scope,
            id,
            usageAlertKey({ organizationId, scope, id, period: calendar.day, kind: 'spike' }),
            {
              type: 'usage_spike',
              scope,
              day: calendar.day,
              tokens: compact.format(Number(trend.dayTokens)),
              average: compact.format(Number(trend.dailyAverageTokens)),
            },
          );
        }
      }
    }
  }

  /**
   * Raises one usage alert for the organization's owners and admins not yet alerted.
   * @param organizationId - Tenant.
   * @param scope - Scope the alert is about.
   * @param scopeId - Its project, member, account or organization id.
   * @param key - Dedupe key, from `usageAlertKey` (also the alert's link).
   * @param subject - Forecast or spike.
   */
  private async deliver(
    organizationId: string,
    scope: BudgetScope,
    scopeId: string,
    key: string,
    subject: Extract<NotificationSubject, { type: 'usage_forecast' | 'usage_spike' }>,
  ): Promise<void> {
    const recipients = await this.db.transaction().execute(async (tx) => {
      const { rows } = await sql<{ user_id: string; label: string; project_id: string | null }>`
        select m.user_id,
          concat_ws(' · ', org.name, coalesce(p.name, payer.email, account.label)) as label,
          p.id as project_id
        from organization_members m
        join organizations org on org.id = m.organization_id
        -- Deactivated users keep their membership row: never alert them.
        join users recipient on recipient.id = m.user_id and recipient.disabled_at is null
        left join projects p on ${scope}::text = 'project'
          and p.id = ${scopeId} and p.organization_id = org.id
        left join users payer on ${scope}::text = 'member' and payer.id = ${scopeId}
        left join agent_accounts account on ${scope}::text = 'agent_account'
          and account.id = ${scopeId}
        where m.organization_id = ${organizationId} and m.role in ('owner', 'admin')
          and not exists (
            select 1 from notification_receipts n
            where n.user_id = m.user_id and n.type = ${subject.type} and n.dedupe_key = ${key}
          )
        order by m.user_id for share of m
      `.execute(tx);
      const changed: string[] = [];
      for (const row of rows) {
        if (
          await this.notifications.raiseBudget(tx, {
            userId: row.user_id,
            projectId: row.project_id,
            label: row.label,
            dedupeKey: key,
            subject,
          })
        )
          changed.push(row.user_id);
      }
      return changed;
    });
    for (const recipient of recipients) this.notifications.signal(recipient);
  }
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

function usd(value: number): string {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
