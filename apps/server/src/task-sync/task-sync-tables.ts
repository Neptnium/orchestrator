import type { SessionAgentChoice, TaskSyncErrorCode, TaskSyncItemStatus } from '@app/protocol';
import type { ColumnType, Generated, Selectable } from 'kysely';
import type { GeneratedTimestamp, NullableTimestamp } from '../db/schema.js';

/** Table `task_sync_rules`: which labelled issues of a project's tracker become sessions. */
export interface TaskSyncRulesTable {
  id: Generated<string>;
  project_id: string;
  name: string;
  enabled: Generated<boolean>;
  label: string;
  assignee: string | null;
  agent: ColumnType<SessionAgentChoice, string, string>;
  instructions: Generated<string>;
  comment_on_start: Generated<boolean>;
  comment_on_pull_request: Generated<boolean>;
  close_on_merge: Generated<boolean>;
  done_status: string | null;
  poll_minutes: Generated<number>;
  /** Account the sessions run as; null once deleted. */
  created_by: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  /** Next poll; a webhook hint moves it to now. */
  next_poll_at: GeneratedTimestamp;
  last_polled_at: NullableTimestamp;
  last_error_code: TaskSyncErrorCode | null;
  last_error_message: string | null;
  last_error_at: NullableTimestamp;
}

/** Table `task_sync_items`: one row per rule and matched issue, unique on both. */
export interface TaskSyncItemsTable {
  id: Generated<string>;
  rule_id: string;
  project_id: string;
  tracker_id: string;
  issue_id: string;
  issue_key: string;
  issue_title: string;
  issue_url: string;
  status: Generated<TaskSyncItemStatus>;
  session_id: string | null;
  pull_request_url: string | null;
  /** The tracker refused a write: comments and closing are skipped. */
  read_only: Generated<boolean>;
  /** Provider id of the "work started" comment, once written. */
  start_comment_id: string | null;
  /** Provider id of the pull request status comment, once written. */
  pr_comment_id: string | null;
  /** The status text last written in that comment. */
  pr_comment_status: string | null;
  error_code: TaskSyncErrorCode | null;
  error_message: string | null;
  error_at: NullableTimestamp;
  attempts: Generated<number>;
  /** Lease and backoff: the poller handles the row again only after this time. */
  next_attempt_at: GeneratedTimestamp;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** A selected rule row. */
export type TaskSyncRuleRow = Selectable<TaskSyncRulesTable>;

/** A selected synced issue row. */
export type TaskSyncItemRow = Selectable<TaskSyncItemsTable>;
