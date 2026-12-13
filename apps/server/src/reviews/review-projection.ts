import { Inject, Injectable } from '@nestjs/common';
import {
  canTransitionReviewRun,
  isTerminalReviewRunStatus,
  PullRequestUrlSchema,
  type SessionEvent,
} from '@app/protocol';
import { sql, type UpdateObject } from 'kysely';
import { secrets } from '../common/secrets.js';
import type { Tx } from '../db/database.js';
import type { Database, SessionRow } from '../db/schema.js';
import { JobsService } from '../jobs/jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { ACTIVE_REVIEW_STATUSES, type ReviewRow } from './review-row.js';

const EVENT_TYPES = new Set<SessionEvent['type']>([
  'turn.started',
  'turn.completed',
  'review.submitted',
  'prompt.cancelled',
  'agent.error',
  'session.recovering',
  'session.detached',
  'session.failed',
  'session.crashed',
  'session.stopped',
]);

/**
 * Why a review failed when its reviewer was stopped before it submitted:
 * shown on the run, from the stop events or, in recovery, the stop request.
 */
export const REVIEWER_STOPPED_REASON = 'The reviewer session stopped without a submission.';

/** Committed review changes the event log will signal after ingest. */
export interface ReviewChange {
  /** Worker whose review changed. */
  workerId: string;
  /** Owner of a newly raised notification, if any. */
  notificationOwner: string | null;
}

/** Projects review lifecycle changes in the transaction that observed them. */
@Injectable()
export class ReviewProjection {
  constructor(
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  /**
   * Locks the worker before a submission batch locks its reviewer and run.
   * Deleting a worker can lock both sessions in this order.
   * @param tx - Event log transaction.
   * @param reviewerId - Session sending the batch.
   * @param sandboxId - Authenticated sandbox.
   */
  async lockSubmissionWorker(tx: Tx, reviewerId: string, sandboxId: string): Promise<void> {
    await tx
      .selectFrom('review_runs as run')
      .innerJoin('sessions as reviewer', 'reviewer.id', 'run.reviewer_session_id')
      .innerJoin('sessions as worker', 'worker.id', 'run.session_id')
      .select('worker.id')
      .where('reviewer.id', '=', reviewerId)
      .where('reviewer.sandbox_id', '=', sandboxId)
      .where('run.status', 'in', ACTIVE_REVIEW_STATUSES)
      .forShare('worker')
      .executeTakeFirst();
  }

  /**
   * Applies a newly appended event of the reviewer's own session.
   * @param tx - Event log transaction.
   * @param session - Session the event belongs to.
   * @param event - Validated, redacted event being appended.
   * @returns The worker and any notification owner to signal after commit.
   */
  async apply(tx: Tx, session: SessionRow, event: SessionEvent): Promise<ReviewChange | null> {
    if (session.role !== 'reviewer' || !EVENT_TYPES.has(event.type)) return null;
    const run = await tx
      .selectFrom('review_runs')
      .selectAll()
      .where('reviewer_session_id', '=', session.id)
      .where('status', 'in', ACTIVE_REVIEW_STATUSES)
      .forUpdate()
      .executeTakeFirst();
    if (run === undefined) return null;
    switch (event.type) {
      case 'turn.started':
        if (event.payload.commandId !== run.prompt_command_id) return null;
        return this.changed(
          await this.transition(tx, run, 'running', {
            started_at: sql<Date>`clock_timestamp()`,
            turn_id: event.payload.turnId,
          }),
        );
      case 'review.submitted':
        if (event.payload.reviewId !== run.id) return null;
        return this.complete(tx, run, session.owner_id, event.payload);
      case 'turn.completed':
        if (event.payload.turnId !== run.turn_id) return null;
        return this.changed(
          await this.fail(tx, run, 'The review turn ended without a submission.'),
        );
      case 'prompt.cancelled':
        if (event.payload.commandId !== run.prompt_command_id) return null;
        return this.changed(await this.fail(tx, run, 'The review prompt was cancelled.'));
      case 'agent.error':
        if (!event.payload.fatal) return null;
        return this.changed(
          await this.fail(tx, run, event.payload.message || 'The reviewer failed.'),
        );
      case 'session.recovering':
        return this.changed(await this.fail(tx, run, 'The reviewer lost its runner buffer.'));
      case 'session.failed':
      case 'session.crashed':
        return this.changed(
          await this.fail(tx, run, event.payload.message || 'The reviewer failed.'),
        );
      case 'session.detached':
      case 'session.stopped':
        return this.changed(await this.fail(tx, run, REVIEWER_STOPPED_REASON));
      default:
        return null;
    }
  }

  /**
   * Fails an active run with a user-visible cause.
   * @param tx - Lifecycle transaction.
   * @param run - Locked review row.
   * @param reason - Failure description.
   * @returns Updated run, or null if already final.
   */
  fail(tx: Tx, run: ReviewRow, reason: string): Promise<ReviewRow | null> {
    return this.transition(tx, run, 'failed', { reason: secrets.redact(reason).slice(0, 1000) });
  }

  /**
   * Applies a legal status transition and durably schedules final effects.
   * @param tx - Lifecycle transaction.
   * @param run - Locked review row.
   * @param status - Next review status.
   * @param changes - Data that belongs to the transition.
   * @returns Updated run, or null if the transition is disallowed.
   */
  async transition(
    tx: Tx,
    run: ReviewRow,
    status: ReviewRow['status'],
    changes: UpdateObject<Database, 'review_runs'>,
  ): Promise<ReviewRow | null> {
    if (!canTransitionReviewRun(run.status, status)) return null;
    const final = isTerminalReviewRunStatus(status);
    const updated = await tx
      .updateTable('review_runs')
      .set({
        ...changes,
        status,
        ...(final ? { ended_at: sql<Date>`clock_timestamp()` } : {}),
        ...(final && status !== 'completed' ? { effects_at: sql<Date>`clock_timestamp()` } : {}),
      })
      .where('id', '=', run.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (status === 'completed') {
      await this.jobs.send('reviews.reconcile', { stage: 'effects', runId: run.id }, { db: tx });
    }
    if (final && run.reviewer_session_id !== null) {
      await this.jobs.send('reviews.reconcile', { stage: 'stop', runId: run.id }, { db: tx });
    }
    return updated;
  }

  private async complete(
    tx: Tx,
    run: ReviewRow,
    ownerId: string,
    { verdict, summary, comments }: Extract<SessionEvent, { type: 'review.submitted' }>['payload'],
  ): Promise<ReviewChange | null> {
    const updated = await this.transition(tx, run, 'completed', {
      verdict,
      summary,
      comments: JSON.stringify(comments),
    });
    if (updated === null) return null;
    const pr = await tx
      .selectFrom('pull_requests')
      .select('url')
      .where('session_id', '=', run.session_id)
      .where('number', '=', run.pull_request_number)
      .executeTakeFirst();
    const url = PullRequestUrlSchema.safeParse(pr?.url);
    const notification = await this.notifications.raise(
      {
        sessionId: run.session_id,
        dedupeKey: run.id,
        subject: {
          type: 'review_completed',
          pullRequestNumber: run.pull_request_number,
          verdict,
          commentCount: comments.length,
        },
        ...(url.success && { pullRequest: { number: run.pull_request_number, url: url.data } }),
      },
      tx,
    );
    return { workerId: run.session_id, notificationOwner: notification === null ? null : ownerId };
  }

  private changed(run: ReviewRow | null): ReviewChange | null {
    return run === null ? null : { workerId: run.session_id, notificationOwner: null };
  }
}
