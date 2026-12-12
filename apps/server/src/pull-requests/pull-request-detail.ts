import {
  combineCheckStates,
  GitHostSchema,
  mergeabilityOf,
  type PullRequestDetail,
  PullRequestDetailSchema,
  pullRequestStateOf,
  reviewStateOf,
} from '@app/protocol';
import type { PullRequestDetails, RepositoryRef } from '../git-host/git-host-provider.js';

/** Longest author login the DTO carries, in characters. */
const MAX_AUTHOR_LENGTH = 200;

/** What {@link openedPullRequestDetail} builds the DTO from. */
export interface OpenedPullRequest {
  /** Name of the git host provider, for example `github`. */
  host: string;
  /** Repository holding the pull request. */
  repository: RepositoryRef;
  /** The pull request, as the git host answered when it was opened or read. */
  details: PullRequestDetails;
  /** When the git host answered. */
  readAt: Date;
}

/**
 * Builds the `PullRequestDetail` answered by the route that opens a pull
 * request, from the one reading that route made.
 *
 * @remarks
 * It says what the git host answered about the pull request itself: number,
 * page, title, state, branches, counts, mergeability. It lists no commit,
 * no check and no review: opening a pull request reads none of them (each
 * needs a call, and a permission, of its own). `checks.state` is `none` and
 * `reviews.state` is what a pull request without a review has. The pull
 * request sync reads the rest and replaces this first picture.
 *
 * @param opened - The git host's answer and where it comes from.
 * @returns The DTO, or null when the answer cannot be expressed in it: a
 *   host the protocol does not know, a page that is not an `https` URL, a
 *   commit id or a date it cannot read.
 */
export function openedPullRequestDetail(opened: OpenedPullRequest): PullRequestDetail | null {
  const { details } = opened;
  const host = GitHostSchema.safeParse(opened.host);
  if (!host.success) return null;
  const detail = PullRequestDetailSchema.safeParse({
    host: host.data,
    repository: opened.repository,
    number: details.number,
    url: details.url,
    title: details.title,
    state: pullRequestStateOf(details),
    draft: details.draft,
    author: details.author === null ? null : details.author.slice(0, MAX_AUTHOR_LENGTH),
    head: { ref: details.head.ref, sha: details.head.sha },
    base: { ref: details.base.ref, sha: details.base.sha },
    changedFiles: details.changedFiles,
    additions: details.additions,
    deletions: details.deletions,
    commitCount: details.commitCount,
    commits: [],
    checks: { state: combineCheckStates([]), items: [] },
    reviews: {
      // Until project settings say whether a review is needed, it is.
      state: reviewStateOf([], { headCommit: details.head.sha, required: true }),
      items: [],
    },
    mergeability: {
      state: mergeabilityOf(details.mergeability),
      hostState: details.mergeability.state,
    },
    autoFixInProgress: false,
    createdAt: isoTimestamp(details.createdAt),
    updatedAt: isoTimestamp(details.updatedAt),
    closedAt: details.closedAt === null ? null : isoTimestamp(details.closedAt),
    mergedAt: details.mergedAt === null ? null : isoTimestamp(details.mergedAt),
    syncedAt: opened.readAt.toISOString(),
  });
  return detail.success ? detail.data : null;
}

/**
 * Normalises a date of the git host to the protocol's timestamp format.
 *
 * @param value - ISO 8601 date, as the host wrote it.
 * @returns The same instant as `Date.prototype.toISOString` writes it; the
 *   value unchanged when it is not a date (the DTO's schema then refuses it).
 */
function isoTimestamp(value: string): string {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toISOString();
}
