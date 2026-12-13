import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, type Db } from '../db/database.js';
import { JobsService } from '../jobs/jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { monthlyBudgetUsage } from './budget-accounting.js';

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

  /** Offers each breached soft threshold once per recipient, scope and UTC month. */
  async warn(): Promise<void> {
    const budgets = (await monthlyBudgetUsage(this.db, null)).filter(({ soft }) => soft);
    for (const budget of budgets) {
      const key = JSON.stringify([
        budget.organization_id,
        budget.scope,
        budget.scope_id,
        budget.month,
      ]);
      const recipients = await this.db.transaction().execute(async (tx) => {
        const { rows } = await sql<{ user_id: string; label: string; project_id: string | null }>`
          select m.user_id, concat_ws(' · ', org.name, coalesce(p.name, payer.email)) as label,
            p.id as project_id
          from organization_members m
          join organizations org on org.id = m.organization_id
          left join projects p on ${budget.scope}::text = 'project'
            and p.id = ${budget.scope_id} and p.organization_id = org.id
          left join organization_members billed on ${budget.scope}::text = 'member'
            and billed.user_id = ${budget.scope_id} and billed.organization_id = org.id
          left join users payer on payer.id = billed.user_id
          where m.organization_id = ${budget.organization_id}
            and (m.role in ('owner', 'admin') or
              (${budget.scope}::text = 'member' and m.user_id = ${budget.scope_id}))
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
                month: budget.month.slice(0, 7),
                percent: budget.settings.softPercent,
              },
            })
          )
            changed.push(row.user_id);
        }
        return changed;
      });
      for (const recipient of recipients) this.notifications.signal(recipient);
    }
  }
}
