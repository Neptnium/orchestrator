import type { PullRequestDetail, PullRequestReview } from '@app/protocol';
import type { DbOrTx } from '../db/database.js';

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

/** Optional server wiring for pull request snapshots. */
export interface ReviewInputs {
  pullRequests?: ReviewPullRequests;
}

/** Public review item that pull request sync can combine with host reviews. */
export type BuiltInReview = PullRequestReview & {
  source: 'built_in';
  state: 'approved' | 'changes_requested';
};
