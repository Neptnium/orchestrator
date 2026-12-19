import { sql } from 'kysely';
import { sessionWriteAccess } from '../organizations/resource-membership.js';
import type { DbOrTx } from '../db/database.js';
import type { SessionRow } from '../db/schema.js';
import type { SandboxStatus } from '@app/protocol';
import type { PullRequestSummaryColumns } from '../pull-requests/pull-request-mapping.js';
import { handoffBarrier } from './handoff/fence.js';
import type { WorkerReportRow } from '../worker-reports/worker-report-store.js';

/**
 * A row read by {@link selectSessions}: everything `toSessionSummary` needs.
 *
 * @remarks
 * The `sessions` columns, and the columns of the session's pull request
 * that the summary and the board read (`pr_*`, null when it has none).
 */
export type SessionSummaryRow = SessionRow &
  PullRequestSummaryColumns & {
    can_write?: boolean | null;
    handoff_pending?: boolean;
    activity_sandbox_status: SandboxStatus | null;
    activity_runner_connected: boolean | null;
    activity_runner_seen_at: Date | null;
    activity_sandbox_updated_at: Date | null;
    report_id: WorkerReportRow['id'] | null;
    report_state: WorkerReportRow['state'] | null;
    report_note: WorkerReportRow['note'];
    report_pr_url: WorkerReportRow['pr_url'];
    report_waiting_for_ms: WorkerReportRow['waiting_for_ms'];
    report_created_at: WorkerReportRow['created_at'] | null;
    personal_pinned_at: Date | null;
  };

/**
 * Starts a read of sessions that become `SessionSummary` or `SessionDetail`
 * values: lists, details, the board and the project stream.
 *
 * @remarks
 * The one place where those reads are built, so the inputs that live in
 * other tables are joined here once, as a left join, and every reader gets
 * them: today the session's pull request (`pull_requests`, one row per
 * session at most). Callers filter with qualified column names
 * (`sessions.owner_id`), which stay unambiguous after the join.
 *
 * @param db - Connection or transaction.
 * @param viewerId - Caller whose write access and personal pin are included, when known.
 * @returns A select query over `sessions` with its pull request columns,
 *   without conditions; each row is a {@link SessionSummaryRow}.
 */
export function selectSessions(db: DbOrTx, viewerId?: string) {
  return db
    .selectFrom('sessions')
    .leftJoin('pull_requests as pr', 'pr.session_id', 'sessions.id')
    .leftJoin('sandboxes as activity_sandbox', 'activity_sandbox.id', 'sessions.sandbox_id')
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('worker_reports')
          .selectAll()
          .whereRef('worker_reports.session_id', '=', 'sessions.id')
          .orderBy('worker_reports.seq', 'desc')
          .limit(1)
          .as('worker_report'),
      (join) => join.onTrue(),
    )
    .selectAll('sessions')
    .select(
      viewerId === undefined
        ? sql<Date | null>`null`.as('personal_pinned_at')
        : sql<Date | null>`(
            select user_pins.pinned_at from user_pins
            where user_pins.user_id = ${viewerId}
              and user_pins.kind = 'session' and user_pins.resource_id = sessions.id
              and user_pins.organization_id = coalesce(
                (select organization_id from projects where id = sessions.project_id),
                (select current_organization_id from users where id = ${viewerId})
              )
          )`.as('personal_pinned_at'),
    )
    .select([
      'pr.number as pr_number',
      'pr.url as pr_url',
      'pr.state as pr_state',
      'pr.checks_state as pr_checks_state',
      'pr.review_state as pr_review_state',
      'pr.mergeability as pr_mergeability',
      'pr.auto_fix_in_progress as pr_auto_fix_in_progress',
      'activity_sandbox.status as activity_sandbox_status',
      'activity_sandbox.runner_connected as activity_runner_connected',
      'activity_sandbox.runner_last_seen_at as activity_runner_seen_at',
      'activity_sandbox.updated_at as activity_sandbox_updated_at',
      'worker_report.id as report_id',
      'worker_report.note as report_note',
      'worker_report.pr_url as report_pr_url',
      'worker_report.waiting_for_ms as report_waiting_for_ms',
      'worker_report.created_at as report_created_at',
    ])
    .select((eb) => [
      (viewerId === undefined ? sql<boolean | null>`null` : sessionWriteAccess(viewerId)).as(
        'can_write',
      ),
      eb
        .exists(handoffBarrier(db, eb.ref('sessions.id')).select('id'))
        .$castTo<boolean>()
        .as('handoff_pending'),
      sql<WorkerReportRow['state'] | null>`worker_report.state`.as('report_state'),
    ]);
}
