import type { ReviewRun, SessionAutomation } from '@app/protocol';
import type { ColumnType, Generated, Selectable } from 'kysely';
import type { GeneratedTimestamp, NullableTimestamp } from '../db/schema.js';

/** Session automation JSON, with older rows storing only their explicit toggles. */
export type AutomationColumn = ColumnType<Partial<SessionAutomation>, string | undefined, string>;

/** Review history with private command and turn correlation fields. */
export interface ReviewRunsTable {
  id: string;
  session_id: string;
  reviewer_session_id: Generated<string | null>;
  pull_request_number: number;
  pull_request_title: string;
  head_commit: string;
  agent: ColumnType<ReviewRun['agent'], string, never>;
  trigger: ReviewRun['trigger'];
  status: ReviewRun['status'];
  verdict: Generated<ReviewRun['verdict']>;
  summary: Generated<string | null>;
  comments: ColumnType<ReviewRun['comments'], string | undefined, string>;
  delivery_command_id: Generated<string | null>;
  delivered_at: NullableTimestamp;
  reason: Generated<string | null>;
  requested_at: GeneratedTimestamp;
  started_at: NullableTimestamp;
  ended_at: NullableTimestamp;
  archived_at: NullableTimestamp;
  prompt_command_id: Generated<string | null>;
  turn_id: Generated<string | null>;
  effects_at: NullableTimestamp;
}

/** A stored review run. */
export type ReviewRow = Selectable<ReviewRunsTable>;

/**
 * Builds the protocol DTO from a stored run.
 * @param row - Stored run.
 * @returns The public review and its delivery receipt.
 */
export function toReviewRun(row: ReviewRow): ReviewRun {
  return {
    id: row.id,
    sessionId: row.session_id,
    reviewerSessionId: row.reviewer_session_id,
    pullRequestNumber: row.pull_request_number,
    pullRequestTitle: row.pull_request_title,
    headCommit: row.head_commit,
    agent: row.agent,
    trigger: row.trigger,
    status: row.status,
    verdict: row.verdict,
    summary: row.summary,
    comments: row.comments,
    delivery:
      row.delivery_command_id === null || row.delivered_at === null
        ? null
        : { commandId: row.delivery_command_id, deliveredAt: row.delivered_at.toISOString() },
    reason: row.reason,
    requestedAt: row.requested_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    endedAt: row.ended_at?.toISOString() ?? null,
    archivedAt: row.archived_at?.toISOString() ?? null,
  };
}

/** Run statuses that can still change. */
export const ACTIVE_REVIEW_STATUSES = ['requested', 'running'] as const;
