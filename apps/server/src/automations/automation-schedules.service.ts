import { Inject, Injectable } from '@nestjs/common';
import type { AutomationSchedule, SchedulePreview } from '@app/protocol';
import { sql } from 'kysely';
import type { Schedule } from 'pg-boss';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { JobsService } from '../jobs/jobs.service.js';
import { automationError } from './automation-errors.js';

/** Injection token of the clock used by automation previews and run timestamps. */
export const AUTOMATION_CLOCK = Symbol('AUTOMATION_CLOCK');

/** A clock yielding the current instant. */
export type AutomationClock = () => Date;

/** Projects durable automation definitions into pg-boss's schedule table. */
@Injectable()
export class AutomationSchedules {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(AUTOMATION_CLOCK) private readonly now: AutomationClock,
  ) {}

  /**
   * Serializes startup reconciliation with schedule-changing writes.
   * @param tx - Transaction holding the lock until both writes commit.
   */
  async lock(tx: Tx): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtext('orch.automation.schedules'))`.execute(tx);
  }

  /**
   * Reconciles definitions with scheduler state, including orphaned schedules.
   * @returns When all corrections commit.
   */
  async reconcile(): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.lock(tx);
      const rows = await tx
        .selectFrom('automations')
        .innerJoin('projects', 'projects.id', 'automations.project_id')
        .select(['automations.id', 'automations.cron', 'automations.time_zone'])
        .where('enabled', '=', true)
        .where('projects.archived_at', 'is', null)
        .execute();
      const wanted = new Map<string, { id: string; cron: string; time_zone: string }>();
      for (const { id, cron, time_zone } of rows) {
        if (cron !== null && time_zone !== null) wanted.set(id, { id, cron, time_zone });
      }
      let cursor: Schedule | undefined;
      do {
        const schedules = await this.jobs.automationSchedules(cursor);
        for (const schedule of schedules) {
          const row = wanted.get(schedule.key);
          if (row === undefined) {
            await this.jobs.unscheduleAutomation(tx, schedule.key);
          } else {
            const data = schedule.data as { automationId?: string } | undefined;
            if (
              schedule.cron !== row.cron ||
              schedule.timezone !== row.time_zone ||
              data?.automationId !== row.id
            ) {
              await this.jobs.scheduleAutomation(tx, row.id, row.cron, row.time_zone);
            }
            wanted.delete(row.id);
          }
        }
        cursor = schedules.at(-1);
      } while (cursor !== undefined);
      for (const row of wanted.values()) {
        await this.jobs.scheduleAutomation(tx, row.id, row.cron, row.time_zone);
      }
    });
  }

  /**
   * Adds or removes one schedule in the same transaction as its definition.
   * An event automation (no cron) has none.
   * @param tx - Transaction holding the schedule lock.
   * @param row - Automation id, cron, time zone and enabled flag.
   * @param archived - Whether the owning project is archived.
   */
  async sync(
    tx: Tx,
    row: { id: string; cron: string | null; time_zone: string | null; enabled: boolean },
    archived: boolean,
  ): Promise<void> {
    if (row.enabled && !archived && row.cron !== null && row.time_zone !== null) {
      await this.jobs.scheduleAutomation(tx, row.id, row.cron, row.time_zone);
    } else {
      await this.jobs.unscheduleAutomation(tx, row.id);
    }
  }

  /**
   * Updates schedules when a project is archived or restored.
   * @param tx - Project update transaction holding the schedule lock.
   * @param projectId - Updated project.
   * @param archived - The project's new archive state.
   */
  async syncProject(tx: Tx, projectId: string, archived: boolean): Promise<void> {
    const rows = await tx
      .selectFrom('automations')
      .selectAll()
      .where('project_id', '=', projectId)
      .execute();
    for (const row of rows) await this.sync(tx, row, archived);
  }

  /**
   * Previews a schedule using pg-boss and the injected reference time.
   * @param schedule - A protocol-validated cron expression and time zone.
   * @param count - Number of future occurrences.
   * @returns Upcoming firing times.
   * @throws HttpException with code `invalid_schedule` when the scheduler refuses it.
   */
  preview(schedule: AutomationSchedule, count: number): SchedulePreview {
    try {
      return {
        nextRuns: this.jobs
          .previewSchedule(schedule.cron, {
            tz: schedule.timeZone,
            count,
            from: this.now(),
          })
          .map((time) => time.toISOString()),
      };
    } catch {
      throw automationError('invalid_schedule');
    }
  }
}
