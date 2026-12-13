import type { IssueTrackerKind } from '@app/protocol';
import type { ColumnType, Selectable } from 'kysely';
import type { GeneratedTimestamp } from '../db/schema.js';

/** The active tracker and sealed credentials of a project. */
export interface ProjectIssueTrackersTable {
  id: string;
  project_id: string;
  provider: IssueTrackerKind;
  /** Provider scope, without credentials. */
  scope: ColumnType<object, string, string>;
  sealed: Buffer | null;
  key_id: string | null;
}

/** A selected project tracker row. */
export type ProjectIssueTrackerRow = Selectable<ProjectIssueTrackersTable>;

/** Durable comment and delivery state for a session created from a tracker issue. */
export interface SessionIssuesTable {
  session_id: string;
  tracker_id: string;
  issue_id: string;
  comment_id: string | null;
  delivered_status: string | null;
  next_delivery_at: GeneratedTimestamp;
}
