import { Inject, Injectable } from '@nestjs/common';
import {
  canTransitionReviewRun,
  isTerminalReviewRunStatus,
  type SessionEvent,
} from '@app/protocol';
import { sql, type UpdateObject } from 'kysely';
import { secrets } from '../common/secrets.js';
import type { Tx } from '../db/database.js';
import type { Database, SessionRow } from '../db/schema.js';
import { JobsService } from '../jobs/jobs.service.js';
import { ACTIVE_REVIEW_STATUSES, type ReviewRow } from './review-row.js';

const EVENT_TYPES = new Set<SessionEvent['type']>([
  'turn.started',
  'turn.completed',
  'review.submitted',
  'prompt.cancelled',
  'agent.error',
  'session.detached',
  'session.failed',
  'session.crashed',
  'session.stopped',
]);

/** Projects review lifecycle changes in the transaction that observed them. */
@Injectable()
export class ReviewProjection {
  constructor(@Inject(JobsService) private readonly jobs: JobsService) {}

  /**
   * Applies a newly appended event of the reviewer's own session.
   * @param tx - Event log transaction.
   * @param session - Session the event belongs to.
   * @param event - Validated, redacted event being appended.
   * @returns The worker session id if its review changed.
   */
  async apply(tx: Tx, session: SessionRow, event: SessionEvent): Promise<string | null> {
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
        return this.changed(
          await this.transition(tx, run, 'completed', {
            verdict: event.payload.verdict,
            summary: event.payload.summary,
            comments: JSON.stringify(event.payload.comments),
          }),
        );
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
      case 'session.failed':
      case 'session.crashed':
        return this.changed(
          await this.fail(tx, run, event.payload.message || 'The reviewer failed.'),
        );
      case 'session.detached':
      case 'session.stopped':
        return this.changed(
          await this.fail(tx, run, 'The reviewer session stopped without a submission.'),
        );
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

  private changed(run: ReviewRow | null): string | null {
    return run?.session_id ?? null;
  }
}
