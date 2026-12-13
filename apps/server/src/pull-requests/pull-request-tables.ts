import type {
  ChecksState,
  HostMergeState,
  Mergeability,
  PullRequestCheck,
  PullRequestCommit,
  PullRequestLinkOrigin,
  PullRequestReview,
  PullRequestState,
  ReviewState,
  SessionAutomation,
} from '@app/protocol';
import type { ColumnType, Generated, Selectable } from 'kysely';
import type { GeneratedTimestamp, NullableTimestamp } from '../db/schema.js';

/** A `jsonb` column with a database default: read as its value, written as JSON text. */
export type JsonColumn<T> = ColumnType<T, string | undefined, string>;

/**
 * The parts of a pull request the sync reads from the git host, one answer
 * each. Their ETags are stored under these names.
 */
export const PULL_REQUEST_PARTS = [
  'pullRequest',
  'commits',
  'checkRuns',
  'statuses',
  'reviews',
  'comments',
] as const;

/** A part of a pull request read from the git host, see {@link PULL_REQUEST_PARTS}. */
export type PullRequestPart = (typeof PULL_REQUEST_PARTS)[number];

/**
 * The ETags of the answers a stored copy was built from.
 *
 * @remarks
 * `version` names the format of the copy: a server whose mapping changed
 * rewrites every copy once, even when the host's answers did not change.
 * A part the sync did not read, or whose answer had no ETag, is null.
 */
export interface StoredValidators {
  /** Format of the stored copy. */
  version?: number;
  /** ETag of each part's answer. */
  parts?: Partial<Record<PullRequestPart, string | null>>;
  /** Validator for the built-in reviews combined with the host's reviews. */
  builtInReviews?: string;
}

/**
 * Table `pull_requests`: one row per session the sync follows.
 *
 * @remarks
 * `number` is null until a pull request is linked; the copy columns are
 * then null too. `state`, `checks_state`, `review_state` and `mergeability`
 * are the inputs of the board, derived from the same reading as the copy.
 * `next_sync_at` null means the sync is not scheduled (closed, merged, or
 * a repository the git host cannot follow).
 */
export interface PullRequestsTable {
  session_id: string;
  /** Name of the git host (`github`). */
  host: string;
  /** Repository on the git host; null when the session's URL names none. */
  repo_owner: string | null;
  repo_name: string | null;
  /** When the git host confirmed that the repository is the session's. */
  repository_checked_at: NullableTimestamp;
  number: number | null;
  link_origin: PullRequestLinkOrigin | null;
  linked_at: NullableTimestamp;
  url: string | null;
  title: string | null;
  /** The host's own state; `state` folds the draft flag in. */
  host_state: 'open' | 'closed' | 'merged' | null;
  draft: boolean | null;
  author: string | null;
  head_ref: string | null;
  head_sha: string | null;
  base_ref: string | null;
  base_sha: string | null;
  changed_files: number | null;
  additions: number | null;
  deletions: number | null;
  commit_count: number | null;
  /** The host's `mergeable`; null while it computes it. */
  mergeable: boolean | null;
  merge_state: HostMergeState | null;
  commits: JsonColumn<PullRequestCommit[]>;
  checks: JsonColumn<PullRequestCheck[]>;
  reviews: JsonColumn<PullRequestReview[]>;
  state: PullRequestState | null;
  checks_state: ChecksState | null;
  review_state: ReviewState | null;
  /**
   * Whether some check of the head commit had not finished at the last
   * reading, from every check read (the stored `checks` keep at most 200);
   * null before the first such reading.
   */
  checks_pending: boolean | null;
  /** The last completed CI occurrence (`ciOccurrence`), for event automations; null before the first. */
  ci_occurrence: string | null;
  /** A superseded read updated the copy before reviews could act on the change. */
  review_change_pending: Generated<boolean>;
  mergeability: Mergeability | null;
  /** Projection of the session's log, see `autoFixProgress`. */
  auto_fix_in_progress: Generated<boolean>;
  host_created_at: NullableTimestamp;
  host_updated_at: NullableTimestamp;
  closed_at: NullableTimestamp;
  merged_at: NullableTimestamp;
  etags: JsonColumn<StoredValidators>;
  /**
   * The session's toggles a sync was last asked for; null before the first.
   * A dispatcher pass makes due a session whose toggles differ from it.
   */
  automation_seen: ColumnType<SessionAutomation | null, string | null | undefined, string | null>;
  /** Last successful read of the git host. */
  synced_at: NullableTimestamp;
  /** Last time the copy changed. */
  changed_at: NullableTimestamp;
  next_sync_at: NullableTimestamp;
  /**
   * The git host's deadline: the end of its rate limit, set when a read was
   * refused for it and cleared by the next read that is answered. A request
   * for an immediate sync never makes the row due before it.
   */
  not_before: NullableTimestamp;
  /** Last request for an immediate sync (webhook, toggle change, end of a fix). */
  sync_requested_at: NullableTimestamp;
  /** Consecutive failed syncs. */
  sync_failures: Generated<number>;
  sync_error: string | null;
  sync_error_kind: string | null;
  sync_error_at: NullableTimestamp;
  /** `ci_failure` prompts sent since the checks last passed. */
  ci_fix_attempts: Generated<number>;
  /** `merge_conflict` prompts sent since the pull request last merged cleanly. */
  conflict_fix_attempts: Generated<number>;
  /** Counts the times the pull request started to conflict. */
  conflict_episode: Generated<number>;
  /** False from the moment a conflict is seen until the host reports none. */
  was_mergeable: Generated<boolean>;
  /** The automatic fix prompt in flight, and the session's last seq when it was stored. */
  auto_fix_command_id: string | null;
  auto_fix_since_seq: number | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** Kinds of automatic action recorded in `pull_request_actions`. */
export type PullRequestActionKind =
  'link' | 'ci_failure' | 'merge_conflict' | 'review_comment' | 'archive_on_merge';

/**
 * Table `pull_request_actions`: what the server did by itself for a
 * session's pull request, unique per `(session_id, kind, key)`.
 */
export interface PullRequestActionsTable {
  id: string;
  session_id: string;
  kind: PullRequestActionKind;
  /** What the action is about: a head commit, a comment id, a pull request number. */
  key: string;
  /** The runner command the action stored, when it stored one. */
  command_id: string | null;
  created_at: GeneratedTimestamp;
}

/** A selected `pull_requests` row. */
export type PullRequestRow = Selectable<PullRequestsTable>;
