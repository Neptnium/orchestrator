import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { DATABASE, type Db } from '../db/database.js';
import { IssueTrackersService } from './issue-trackers.service.js';

const POLL_INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_DELIVERIES_PER_POLL = 10;

/** Delivers the latest durable PR status to the issue that started a session. */
@Injectable()
export class IssueCommentDelivery {
  private timer: NodeJS.Timeout | null = null;
  private running: { abort: AbortController; done: Promise<void> } | null = null;
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(IssueTrackersService) private readonly trackers: IssueTrackersService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('issue-comments');
  }

  /** Starts polling after server startup. */
  start(): void {
    this.timer ??= setInterval(() => {
      void this.tick().catch(() => {
        this.logger.warn('could not poll issue comment deliveries');
      });
    }, POLL_INTERVAL_MS).unref();
  }

  /** Stops scheduling polls and waits for the bounded in-flight poll. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.running?.abort.abort();
    await this.running?.done.catch(() => undefined);
  }

  /**
   * Makes one bounded pass over pending changes. Concurrent passes in this
   * process share it; other servers skip its locked row.
   *
   * @returns When the pass finishes.
   */
  tick(): Promise<void> {
    if (this.running !== null) return this.running.done;
    const abort = new AbortController();
    const done = this.deliverDue(abort.signal).finally(() => {
      this.running = null;
    });
    this.running = { abort, done };
    return done;
  }

  private async deliverDue(signal: AbortSignal): Promise<void> {
    for (let count = 0; !signal.aborted && count < MAX_DELIVERIES_PER_POLL; count++) {
      if (!(await this.deliverOne(signal))) return;
    }
  }

  private deliverOne(signal: AbortSignal): Promise<boolean> {
    // Use the same expression for the due check and the successful checkpoint.
    // The PR poller can commit a newer snapshot while the comment is in flight.
    const desired = sql<string>`concat(
      'Pull request status: ', pull_requests.state,
      case when pull_requests.checks_state in ('pending', 'passing', 'failing')
        then concat(' (checks: ', pull_requests.checks_state, ')') else '' end,
      chr(10), pull_requests.url
    )`;
    return this.db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom('session_issues')
        .innerJoin(
          'project_issue_trackers',
          'project_issue_trackers.id',
          'session_issues.tracker_id',
        )
        .innerJoin('projects', 'projects.id', 'project_issue_trackers.project_id')
        .innerJoin('pull_requests', 'pull_requests.session_id', 'session_issues.session_id')
        .selectAll('project_issue_trackers')
        .select([
          'session_issues.session_id',
          'session_issues.issue_id',
          'session_issues.comment_id',
          'projects.repo_url',
          'projects.organization_id',
          desired.as('desired'),
        ])
        .where('session_issues.next_delivery_at', '<=', sql<Date>`now()`)
        .where('pull_requests.state', 'is not', null)
        .where('pull_requests.url', 'is not', null)
        .where(sql<boolean>`session_issues.delivered_status is distinct from ${desired}`)
        .orderBy('session_issues.next_delivery_at')
        .orderBy('session_issues.session_id')
        .limit(1)
        .forUpdate('session_issues')
        .skipLocked()
        .executeTakeFirst();
      if (row === undefined) return false;

      const update = tx.updateTable('session_issues').where('session_id', '=', row.session_id);
      let commentId: string | null;
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
      try {
        commentId = await this.trackers.use(row, row, async (tracker) => {
          // A ticket moved into another tracker project or team no longer belongs to this link.
          if ((await tracker.get(row.issue_id, bounded)) === null) return null;
          return tracker.writeComment(row.issue_id, row.comment_id, row.desired, bounded);
        });
      } catch {
        if (signal.aborted) return false;
        this.logger.warn('issue comment delivery failed', {
          sessionId: row.session_id,
          provider: row.provider,
        });
        await update.set({ next_delivery_at: sql<Date>`now() + interval '1 minute'` }).execute();
        return true;
      }
      if (commentId === null) {
        await update.set({ next_delivery_at: sql<Date>`now() + interval '1 hour'` }).execute();
      } else {
        await update
          .set({
            comment_id: commentId,
            delivered_status: row.desired,
            next_delivery_at: sql<Date>`now()`,
          })
          .execute();
      }
      return true;
    });
  }
}
