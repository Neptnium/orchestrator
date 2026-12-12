import { Inject, Injectable } from '@nestjs/common';
import { isTerminalReviewRunStatus, isTerminalSessionStatus } from '@app/protocol';
import { sql } from 'kysely';
import type { Job } from 'pg-boss';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type Tx } from '../db/database.js';
import { type JobPayloads, JobsService } from '../jobs/jobs.service.js';
import { CommandsService } from '../sessions/commands.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { ReviewProjection } from './review-projection.js';
import { ACTIVE_REVIEW_STATUSES } from './review-row.js';
import { ReviewsService } from './reviews.service.js';

const SCAN_INTERVAL_MS = 5_000;

/** Review recovery and durable after-completion work, fenced by pg-boss. */
@Injectable()
export class ReviewReconciler {
  private timer: NodeJS.Timeout | null = null;
  private submitting: Promise<unknown> | null = null;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(ReviewProjection) private readonly projection: ReviewProjection,
    @Inject(ReviewsService) private readonly reviews: ReviewsService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('reviews');
  }

  /** Registers the handler and periodically schedules recovery of orphaned work. */
  async start(): Promise<void> {
    await this.jobs.work('reviews.reconcile', (data, job) => this.reconcile(data, job));
    await this.scheduleScan();
    this.timer = setInterval(() => void this.scheduleScan(), SCAN_INTERVAL_MS);
  }

  /** Stops scheduling scans before the job workers are closed. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.submitting;
  }

  private async scheduleScan(): Promise<void> {
    if (this.submitting !== null) return;
    this.submitting = this.jobs
      .send(
        'reviews.reconcile',
        { stage: 'scan' },
        {
          singletonKey: 'scan',
          singletonSeconds: SCAN_INTERVAL_MS / 1000,
        },
      )
      .catch((error: unknown) => {
        this.logger.warn('could not schedule review recovery', { error: String(error) });
      });
    try {
      await this.submitting;
    } finally {
      this.submitting = null;
    }
  }

  private async reconcile(
    data: JobPayloads['reviews.reconcile'],
    job: Job<unknown>,
  ): Promise<void> {
    const signal = await this.jobs.attemptSignal(this.db, job);
    const afterCommit = await this.db.transaction().execute(async (tx) => {
      const notify = await this.apply(tx, data);
      await this.jobs.complete(tx, job, signal);
      return notify;
    });
    afterCommit?.();
  }

  private apply(tx: Tx, data: JobPayloads['reviews.reconcile']): Promise<(() => void) | undefined> {
    switch (data.stage) {
      case 'scan':
        return this.scan(tx);
      case 'recover':
        return this.recover(tx, data.runId);
      case 'effects':
        return this.finishEffects(tx, data.runId);
      case 'stop':
        return this.stopReviewer(tx, data.runId);
    }
  }

  private async scan(tx: Tx): Promise<undefined> {
    const live = ['provisioning', 'ready', 'running', 'waiting_permission'] as const;
    // A detach deadline comes at least the stop timeout after the request;
    // recovery checks the exact one (cleanup scripts extend it).
    const drained = new Date(Date.now() - this.config.sandbox.stopTimeoutSeconds * 1000);
    const runs = await tx
      .selectFrom('review_runs as run')
      .leftJoin('sessions as reviewer', 'reviewer.id', 'run.reviewer_session_id')
      .leftJoin('sandboxes as sandbox', 'sandbox.id', 'reviewer.sandbox_id')
      .leftJoin('runner_commands as prompt', 'prompt.id', 'run.prompt_command_id')
      .select(['run.id', 'run.status', 'run.effects_at', 'reviewer.status as reviewer_status'])
      .where((eb) =>
        eb.or([
          eb.and([
            eb('run.status', 'in', ACTIVE_REVIEW_STATUSES),
            eb.or([
              eb('reviewer.id', 'is', null),
              eb('reviewer.status', 'not in', live),
              eb('sandbox.id', 'is', null),
              eb('sandbox.status', 'in', ['crashed', 'failed', 'stopped']),
              eb('prompt.status', '=', 'rejected'),
              eb('prompt.id', 'is', null),
              eb.exists(
                eb
                  .selectFrom('runner_commands as detach')
                  .select('detach.id')
                  .whereRef('detach.session_id', '=', 'run.reviewer_session_id')
                  .where('detach.kind', '=', 'session.detach')
                  .where('detach.created_at', '<=', drained),
              ),
            ]),
          ]),
          eb.and([
            eb('run.status', 'not in', ACTIVE_REVIEW_STATUSES),
            eb.or([eb('run.effects_at', 'is', null), eb('reviewer.status', 'in', live)]),
          ]),
        ]),
      )
      .orderBy('run.requested_at')
      .orderBy('run.id')
      .limit(50)
      .execute();

    for (const run of runs) {
      const schedule = async (stage: 'recover' | 'effects' | 'stop'): Promise<void> => {
        await this.jobs.send(
          'reviews.reconcile',
          { stage, runId: run.id },
          {
            db: tx,
            singletonKey: `${stage}:${run.id}`,
            singletonSeconds: SCAN_INTERVAL_MS / 1000,
          },
        );
      };
      if (!isTerminalReviewRunStatus(run.status)) {
        await schedule('recover');
      } else {
        if (run.effects_at === null) await schedule('effects');
        if (
          run.reviewer_status !== null &&
          (live as readonly string[]).includes(run.reviewer_status)
        ) {
          await schedule('stop');
        }
      }
    }
  }

  private async recover(tx: Tx, runId: string): Promise<(() => void) | undefined> {
    const run = await tx
      .selectFrom('review_runs')
      .selectAll()
      .where('id', '=', runId)
      .where('status', 'in', ACTIVE_REVIEW_STATUSES)
      .forUpdate()
      .executeTakeFirst();
    if (run === undefined) return;
    const reason = await this.failureReason(tx, run.reviewer_session_id, run.prompt_command_id);
    if (reason === null) return;
    const changed = await this.projection.fail(tx, run, reason);
    if (changed !== null) {
      return () => {
        this.reviews.notifyChanged(changed);
      };
    }
  }

  private async failureReason(
    tx: Tx,
    reviewerId: string | null,
    promptId: string | null,
  ): Promise<string | null> {
    const reviewer =
      reviewerId === null
        ? undefined
        : await tx
            .selectFrom('sessions')
            .leftJoin('sandboxes', 'sandboxes.id', 'sessions.sandbox_id')
            .select(['sessions.status', 'sandboxes.status as sandbox_status'])
            .where('sessions.id', '=', reviewerId)
            .executeTakeFirst();
    if (
      reviewer?.sandbox_status == null ||
      isTerminalSessionStatus(reviewer.status) ||
      reviewer.status === 'stopping' ||
      ['failed', 'crashed', 'stopped'].includes(reviewer.sandbox_status) ||
      (reviewerId !== null && (await this.missedDetach(tx, reviewerId)))
    ) {
      return 'The reviewer session is unavailable.';
    }
    const prompt =
      promptId === null
        ? undefined
        : await tx
            .selectFrom('runner_commands')
            .select(['status', 'error'])
            .where('id', '=', promptId)
            .executeTakeFirst();
    if (prompt === undefined || prompt.status === 'rejected') {
      return prompt?.error ?? 'The review prompt is unavailable.';
    }
    return null;
  }

  /**
   * Whether a stop was requested and the runner missed its detach deadline.
   * Until then the session still projects a live status, and the runner can
   * deliver a submission it recorded before the stop: the run stays open for
   * it. After the deadline, cleanup forces the stop without those events.
   *
   * @param tx - Recovery transaction.
   * @param sessionId - Reviewer session.
   * @returns Whether the reviewer is gone although its status is still live.
   */
  private async missedDetach(tx: Tx, sessionId: string): Promise<boolean> {
    if ((await this.commands.findDetach(tx, sessionId)) === undefined) return false;
    const deadline = await this.commands.detachDeadline(
      tx,
      sessionId,
      this.config.sandbox.stopTimeoutSeconds,
    );
    return Date.now() >= deadline;
  }

  private async stopReviewer(tx: Tx, runId: string): Promise<(() => void) | undefined> {
    const run = await tx
      .selectFrom('review_runs')
      .selectAll()
      .where('id', '=', runId)
      .where('status', 'not in', ACTIVE_REVIEW_STATUSES)
      .executeTakeFirst();
    if (run?.reviewer_session_id == null) return;
    const id = run.reviewer_session_id;
    const sandboxId = await this.sessions.stopIn(tx, id);
    return () => {
      if (sandboxId !== null) this.sessions.notifyStopping(id, sandboxId);
      this.reviews.notifyChanged(run);
    };
  }

  private async finishEffects(tx: Tx, runId: string): Promise<(() => void) | undefined> {
    const pending = await tx
      .selectFrom('review_runs')
      .select('session_id')
      .where('id', '=', runId)
      .where('effects_at', 'is', null)
      .executeTakeFirst();
    if (pending === undefined) return;
    const context = await this.reviews.lockDeliveryContext(tx, pending.session_id);
    if (context === null) return;
    const run = await tx
      .selectFrom('review_runs')
      .selectAll()
      .where('id', '=', runId)
      .where('status', '=', 'completed')
      .where('effects_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (run === undefined) return;
    let sandboxId: string | null = null;
    if (run.verdict === 'changes_requested' && context.worker.automation.fixReviewComments) {
      const delivery = await this.reviews.deliverIn(tx, run, context);
      if ('sandboxId' in delivery) sandboxId = delivery.sandboxId;
    }
    await tx
      .updateTable('review_runs')
      .set({ effects_at: sql<Date>`now()` })
      .where('id', '=', run.id)
      .execute();
    return () => {
      if (sandboxId !== null) this.commands.notify(sandboxId);
      this.reviews.notifyChanged(run);
    };
  }
}
