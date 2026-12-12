import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  AUTOMATION_RUN_HISTORY_LIMIT,
  CreateSessionRequestSchema,
  hasAutomationRunIntervalElapsed,
  MAX_AUTOMATION_RUN_MESSAGE_LENGTH,
  sessionSlug,
  type AutomationRun,
  type AutomationRunListQuerySchema,
  type AutomationRunPage,
  type AutomationRunTrigger,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import type { Job } from 'pg-boss';
import type { z } from 'zod';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import type { AutomationRunsTable } from '../db/schema.js';
import { JobsService, type JobPayloads } from '../jobs/jobs.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { followAutomationRun } from './automation-outcome.js';
import { automationError } from './automation-errors.js';
import { toAutomationRun } from './automation-records.js';
import { AUTOMATION_CLOCK, type AutomationClock } from './automation-schedules.service.js';

/**
 * Days a scheduled firing receipt is kept.
 *
 * @remarks
 * A receipt only rejects a second delivery of the same firing minute.
 * pg-boss 12.41 keeps a queued `automation.run` job deliverable until its
 * queue's retention has passed (14 days by default, which `JobsService` does
 * not override), and a retry postpones that by its backoff, a few minutes at
 * most. Admission reads the automation row and the run history, never a
 * receipt. Twice the retention leaves a wide margin over the latest delivery.
 */
export const AUTOMATION_FIRING_RETENTION_DAYS = 30;

/**
 * Most firing receipts one `automations.retain` run deletes. The next hourly
 * run continues, so one run stays short whatever the backlog.
 */
export const AUTOMATION_FIRING_PRUNE_LIMIT = 10_000;

/** Receipts deleted per statement, so no statement holds many row locks for long. */
const FIRING_PRUNE_BATCH = 1_000;

type RunRow = Selectable<AutomationRunsTable>;
type LaunchJob = Job<JobPayloads['automation.launch']>;
const ACTIVE = ['starting', 'running'] as const;

class ReservationLost extends Error {}

function startOfUtcMinute(instant: Date): Date {
  return new Date(Math.floor(instant.getTime() / 60_000) * 60_000);
}

/** Records scheduled and manual runs, launches workers and follows their prompt outcomes. */
@Injectable()
export class AutomationRunsService {
  private timer: NodeJS.Timeout | null = null;
  private tracking: Promise<void> | null = null;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(AUTOMATION_CLOCK) private readonly now: AutomationClock,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('automation-runs');
  }

  /** Registers durable workers and starts following outstanding prompt outcomes. */
  async start(): Promise<void> {
    await this.jobs.work('automation.run', async ({ automationId }, job) => {
      // pg-boss's default cron delivery window is the minute containing the
      // occurrence. createdOn survives retries, unlike the job's start time.
      const firing = startOfUtcMinute(job.createdOn);
      const signal = await this.jobs.attemptSignal(this.db, job);
      await this.db.transaction().execute(async (tx) => {
        await this.reserve(tx, automationId, 'schedule', firing);
        await this.jobs.complete(tx, job, signal);
      });
    });
    const pending = await this.db
      .selectFrom('automation_runs')
      .select('id')
      .where('status', '=', 'starting')
      .execute();
    for (const { id } of pending) {
      await this.db.transaction().execute(async (tx) => {
        const run = await tx
          .selectFrom('automation_runs')
          .select('id')
          .where('id', '=', id)
          .where('status', '=', 'starting')
          .forUpdate()
          .executeTakeFirst();
        if (run !== undefined && !(await this.jobs.hasPending(tx, 'automation.launch', id))) {
          await this.queueLaunch(tx, id);
        }
      });
    }
    await this.jobs.work('automation.launch', async ({ runId }, job) => {
      await this.launch(runId, job);
    });
    await this.jobs.work('automations.retain', async () => {
      await this.pruneFirings();
    });
    this.timer = setInterval(() => {
      this.tracking ??= this.track()
        .catch((error: unknown) => {
          this.logger.warn('could not follow automation runs', { error: String(error) });
        })
        .finally(() => {
          this.tracking = null;
        });
    }, 500);
  }

  /** Stops the outcome poller and waits for the current pass. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.tracking;
  }

  /**
   * Deletes the scheduled firing receipts older than
   * {@link AUTOMATION_FIRING_RETENTION_DAYS}: no delivery of their minute can
   * still arrive. At most {@link AUTOMATION_FIRING_PRUNE_LIMIT} per call.
   *
   * @remarks
   * Runs as the hourly `automations.retain` job and is idempotent. Receipts
   * a concurrent transaction holds (a firing, a deleted automation) are left
   * for a later run.
   *
   * @returns The number of receipts deleted.
   */
  async pruneFirings(): Promise<number> {
    let deleted = 0;
    while (deleted < AUTOMATION_FIRING_PRUNE_LIMIT) {
      const batch = Math.min(FIRING_PRUNE_BATCH, AUTOMATION_FIRING_PRUNE_LIMIT - deleted);
      const { rows } = await sql<{ automation_id: string }>`
        delete from automation_firings where (automation_id, scheduled_for) in (
          select automation_id, scheduled_for from automation_firings
          where scheduled_for < now() - make_interval(days => ${AUTOMATION_FIRING_RETENTION_DAYS})
          limit ${batch}
          for update skip locked
        )
        returning automation_id
      `.execute(this.db);
      deleted += rows.length;
      if (rows.length < batch) break;
    }
    if (deleted > 0) this.logger.info('deleted automation firing receipts', { count: deleted });
    return deleted;
  }

  /**
   * Requests a durable manual run for an owned automation.
   * @param ownerId - Authenticated user.
   * @param automationId - Automation to run, including disabled definitions.
   * @returns The recorded run.
   */
  async manual(ownerId: string, automationId: string): Promise<AutomationRun> {
    const row = await this.db
      .transaction()
      .execute((tx) => this.reserve(tx, automationId, 'manual', this.now(), ownerId));
    if (row === undefined) throw new NotFoundException('Automation not found');
    if (row.reason === 'project_archived') throw automationError('project_archived');
    if (row.reason === 'previous_run_active') throw automationError('run_in_progress');
    if (row.reason === 'minimum_interval') throw automationError('run_too_soon');
    return toAutomationRun(row);
  }

  /**
   * Lists the newest retained runs of an owned automation.
   * @param ownerId - Authenticated user.
   * @param automationId - Automation whose history to read.
   * @param query - Paging options.
   * @returns One page and whether an older page exists.
   */
  async history(
    ownerId: string,
    automationId: string,
    query: z.output<typeof AutomationRunListQuerySchema>,
  ): Promise<AutomationRunPage> {
    const owned = await this.db
      .selectFrom('automations')
      .innerJoin('projects', 'projects.id', 'automations.project_id')
      .select('automations.id')
      .where('automations.id', '=', automationId)
      .where('projects.owner_id', '=', ownerId)
      .executeTakeFirst();
    if (owned === undefined) throw new NotFoundException('Automation not found');
    const history = this.db
      .selectFrom('automation_runs')
      .selectAll()
      .where('automation_id', '=', automationId)
      .orderBy('position', 'desc');
    let page = this.db
      .selectFrom(history.limit(AUTOMATION_RUN_HISTORY_LIMIT).as('history'))
      .selectAll()
      .orderBy('position', 'desc');
    if (query.before !== undefined) {
      page = page.where(
        'position',
        '<',
        this.db
          .selectFrom('automation_runs')
          .select('position')
          .where('automation_id', '=', automationId)
          .where('id', '=', query.before),
      );
    }
    const rows = await page.limit(query.limit + 1).execute();
    return {
      runs: rows.slice(0, query.limit).map(toAutomationRun),
      hasMore: rows.length > query.limit,
    };
  }

  private async reserve(
    tx: Tx,
    automationId: string,
    trigger: AutomationRunTrigger,
    scheduledFor: Date,
    ownerId?: string,
  ): Promise<RunRow | undefined> {
    let owned = tx
      .selectFrom('automations')
      .innerJoin('projects', 'projects.id', 'automations.project_id')
      .select([
        'automations.enabled',
        'automations.last_admitted_start_at',
        'automations.last_admitted_trigger',
        'projects.archived_at',
      ])
      .where('automations.id', '=', automationId);
    if (ownerId !== undefined) owned = owned.where('projects.owner_id', '=', ownerId);
    const automation = await owned.forUpdate('automations').forShare('projects').executeTakeFirst();
    if (automation === undefined || (trigger === 'schedule' && !automation.enabled))
      return undefined;
    if (trigger === 'schedule') {
      const receipt = await tx
        .insertInto('automation_firings')
        .values({ automation_id: automationId, scheduled_for: scheduledFor })
        .onConflict((conflict) => conflict.doNothing())
        .returning('automation_id')
        .executeTakeFirst();
      if (receipt === undefined) return undefined;
    }
    const active = await tx
      .selectFrom('automation_runs')
      .selectAll()
      .where('automation_id', '=', automationId)
      .where('status', 'in', ACTIVE)
      .forUpdate()
      .executeTakeFirst();
    const previousActive = active !== undefined && (await this.previousRunIsActive(tx, active));
    const started = this.now();
    const previousStart = automation.last_admitted_start_at;
    // Cron fires on UTC minute boundaries. Compare consecutive scheduled
    // starts at that precision so pickup jitter does not skip an on-time fire.
    // Keep exact elapsed time whenever a manual run participates.
    const scheduledPair = trigger === 'schedule' && automation.last_admitted_trigger === 'schedule';
    const admissionTime = (instant: Date) =>
      (scheduledPair ? startOfUtcMinute(instant) : instant).toISOString();
    const intervalElapsed = hasAutomationRunIntervalElapsed(
      previousStart === null ? null : admissionTime(previousStart),
      admissionTime(started),
    );
    const reason =
      automation.archived_at !== null
        ? 'project_archived'
        : previousActive
          ? 'previous_run_active'
          : intervalElapsed
            ? null
            : 'minimum_interval';
    const run = await tx
      .insertInto('automation_runs')
      .values({
        id: randomUUID(),
        automation_id: automationId,
        trigger,
        scheduled_for: scheduledFor,
        started_at: started,
        status: reason === null ? 'starting' : 'skipped',
        reason,
        session_id: null,
        prompt_command_id: null,
        message: null,
        finished_at: reason === null ? null : started,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (run.status === 'starting') {
      await tx
        .updateTable('automations')
        .set({ last_admitted_start_at: started, last_admitted_trigger: trigger })
        .where('id', '=', automationId)
        .execute();
      await this.queueLaunch(tx, run.id);
    }
    await this.prune(tx, automationId);
    return run;
  }

  private async previousRunIsActive(tx: Tx, run: RunRow): Promise<boolean> {
    if (run.status === 'running')
      return (await followAutomationRun(tx, run, this.now)) === 'running';
    if (await this.jobs.hasPending(tx, 'automation.launch', run.id)) return true;

    // A terminal or missing launch job cannot advance this reservation.
    // The run lock prevents an in-flight launch from committing at the same time.
    await tx
      .updateTable('automation_runs')
      .set({
        status: 'failed',
        reason: 'session_not_created',
        message: 'The launch job ended without creating a session.',
        finished_at: this.now(),
      })
      .where('id', '=', run.id)
      .execute();
    return false;
  }

  private async queueLaunch(tx: Tx, runId: string): Promise<void> {
    await this.jobs.send('automation.launch', { runId }, { db: tx, singletonKey: runId });
  }

  private async launch(runId: string, job: LaunchJob): Promise<void> {
    const signal = await this.jobs.attemptSignal(this.db, job);
    try {
      const run = await this.db
        .selectFrom('automation_runs')
        .innerJoin('automations', 'automations.id', 'automation_runs.automation_id')
        .innerJoin('projects', 'projects.id', 'automations.project_id')
        .select([
          'automation_runs.status',
          'automation_runs.automation_id',
          'automations.name',
          'automations.agent',
          'automations.prompt',
          'automations.project_id',
          'projects.owner_id',
        ])
        .where('automation_runs.id', '=', runId)
        .executeTakeFirst();
      if (run?.status !== 'starting') {
        await this.db.transaction().execute((tx) => this.jobs.complete(tx, job, signal));
        return;
      }
      const request = CreateSessionRequestSchema.parse({
        name: sessionSlug(run.name),
        title: run.name,
        role: 'worker',
        projectId: run.project_id,
      });
      await this.sessions.create({ id: run.owner_id }, request, run.agent, {
        after: async (tx, { sessionId, sandboxId }) => {
          const prompt = await this.commands.enqueue(tx, sandboxId, {
            kind: 'session.prompt',
            sessionId,
            text: run.prompt,
            source: { kind: 'automation', automationId: run.automation_id, runId, name: run.name },
          });
          const updated = await tx
            .updateTable('automation_runs')
            .set({ status: 'running', session_id: sessionId, prompt_command_id: prompt.commandId })
            .where('id', '=', runId)
            .where('status', '=', 'starting')
            .returning('id')
            .executeTakeFirst();
          if (updated === undefined) throw new ReservationLost();
          await this.jobs.complete(tx, job, signal);
        },
      });
    } catch (error) {
      if (!(error instanceof HttpException || error instanceof ReservationLost)) throw error;
      await this.db.transaction().execute(async (tx) => {
        if (error instanceof HttpException) {
          const message = secrets.redact(error.message).slice(0, MAX_AUTOMATION_RUN_MESSAGE_LENGTH);
          await tx
            .updateTable('automation_runs')
            .set({
              status: 'failed',
              reason: 'session_not_created',
              message,
              finished_at: this.now(),
            })
            .where('id', '=', runId)
            .where('status', '=', 'starting')
            .execute();
        }
        await this.jobs.complete(tx, job, signal);
      });
    }
  }

  private async track(): Promise<void> {
    const running = await this.db
      .selectFrom('automation_runs')
      .select('id')
      .where('status', '=', 'running')
      .execute();
    for (const { id } of running) {
      if (this.timer === null) return;
      await this.db.transaction().execute(async (tx) => {
        const row = await tx
          .selectFrom('automation_runs')
          .selectAll()
          .where('id', '=', id)
          .where('status', '=', 'running')
          .forUpdate()
          .executeTakeFirst();
        if (row !== undefined && (await followAutomationRun(tx, row, this.now)) !== 'running') {
          await this.prune(tx, row.automation_id);
        }
      });
    }
  }

  private async prune(tx: Tx, automationId: string): Promise<void> {
    const older = tx
      .selectFrom('automation_runs')
      .select('id')
      .where('automation_id', '=', automationId)
      .orderBy('position', 'desc')
      .offset(AUTOMATION_RUN_HISTORY_LIMIT);
    await tx
      .deleteFrom('automation_runs')
      .where('id', 'in', older)
      .where('status', 'not in', ACTIVE)
      .execute();
  }
}
