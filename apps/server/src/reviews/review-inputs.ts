import type { PullRequestDetail, PullRequestReview } from '@app/protocol';
import type { DbOrTx, Tx } from '../db/database.js';
import type { ReviewRow } from './review-row.js';

/** Injection token of the pull request snapshot adapter. */
export const REVIEW_PULL_REQUESTS = Symbol('REVIEW_PULL_REQUESTS');

/** Fields read from the pull request transaction, without calling the git host. */
export type ReviewPullRequest = Pick<PullRequestDetail, 'state' | 'draft' | 'number' | 'title'> & {
  headCommit: string;
};

/** Pull request signals consumed by reviews. The consumer always re-reads the snapshot. */
export type ReviewPullRequestChange = 'linked' | 'ready' | 'head_changed' | 'closed' | 'merged';

/** A read of the current pull request linked to a worker. */
export interface ReviewPullRequests {
  /** Reads the committed snapshot (or the caller's transaction snapshot). */
  find(db: DbOrTx, sessionId: string): Promise<ReviewPullRequest | null>;
}

/** Default while pull request sync is unavailable. */
export const noReviewPullRequests: ReviewPullRequests = { find: () => Promise.resolve(null) };

/** Injection token of the completion notification adapter. */
export const REVIEW_NOTIFICATIONS = Symbol('REVIEW_NOTIFICATIONS');

/** Writes review_completed in the supplied transaction, deduplicated by run id. */
export interface ReviewNotifications {
  /** Persists a notification and returns an optional after-commit signal. */
  completed(tx: Tx, ownerId: string, run: ReviewRow): Promise<(() => void) | undefined>;
}

/** Default while the notifications backend is unavailable. */
export const noReviewNotifications: ReviewNotifications = {
  completed: () => Promise.resolve(undefined),
};

/** Optional server wiring for pull request snapshots and review completion notifications. */
export interface ReviewInputs {
  pullRequests?: ReviewPullRequests;
  notifications?: ReviewNotifications;
}

/** Public review item that pull request sync can combine with host reviews. */
export type BuiltInReview = PullRequestReview & {
  source: 'built_in';
  state: 'approved' | 'changes_requested';
};
