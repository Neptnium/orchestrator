import {
  type ChecksState,
  type CheckState,
  checkRunState,
  combineCheckStates,
  commitStatusState,
  commitSubject,
  cutToLength,
  GitHostSchema,
  GitShaSchema,
  type HostMergeState,
  HttpsUrlSchema,
  MAX_GIT_REF_LENGTH,
  MAX_PULL_REQUEST_CHECKS,
  MAX_PULL_REQUEST_COMMITS,
  MAX_PULL_REQUEST_REVIEWS,
  MAX_REVIEW_EXCERPT_LENGTH,
  type Mergeability,
  mergeabilityOf,
  type PullRequestCheck,
  type PullRequestCommit,
  type PullRequestDetail,
  type PullRequestReview,
  type PullRequestState,
  pullRequestStateOf,
  PullRequestUrlSchema,
  repositoryKey,
  type ReviewState,
  reviewStateOf,
  type SessionPullRequest,
} from '@app/protocol';
import type {
  CheckRun,
  CombinedStatus,
  PullRequestCommit as HostCommit,
  PullRequestDetails,
  RepositoryRef,
  Review,
  ReviewComment,
} from '../git-host/git-host-provider.js';
import type { BuiltInReview } from '../reviews/review-inputs.js';
import {
  PULL_REQUEST_PARTS,
  type PullRequestPart,
  type PullRequestRow,
  type StoredValidators,
} from './pull-request-tables.js';

/*
 * From what the git host client returns to what the server stores and
 * sends: the copy of a pull request (`pull_requests` columns), the board's
 * inputs, and the protocol's DTOs. Pure functions: the states come from the
 * protocol's mapping functions, and every value is brought within the
 * protocol's limits here, so a stored copy always gives a valid DTO.
 */

/**
 * Format of the stored copy. Raise it when this module maps the host's
 * answers differently: every copy is then rewritten at its next sync, even
 * when its ETags did not change.
 */
export const PULL_REQUEST_COPY_VERSION = 1;

/**
 * Whether a review is needed before a merge. Always true until project
 * settings say otherwise (a later protocol change), as docs/protocol.md
 * states.
 */
export const REVIEW_REQUIRED = true;

/** Longest login or author name kept, in characters (the DTO's limit). */
const MAX_NAME_LENGTH = 200;

/** Longest check name kept, in characters (the DTO's limit). */
const MAX_CHECK_NAME_LENGTH = 255;

/** Owner and repository names a git host accepts; also keeps them one path segment. */
const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/** Everything the sync read about one pull request, in one pass. */
export interface HostSnapshot {
  /** The pull request, with its mergeability. */
  pull: PullRequestDetails;
  /** Its commits, oldest first. */
  commits: HostCommit[];
  /** Check runs of its head commit; null when the server may not read them. */
  checkRuns: CheckRun[] | null;
  /** Commit statuses of its head commit; null when the server may not read them. */
  status: CombinedStatus | null;
  /** Its reviews, oldest first. */
  reviews: Review[];
  /** Its review comments, oldest first; null when they were not read. */
  comments: ReviewComment[] | null;
  /** The validator (ETag) of each answer; null when the host gave none. */
  validators: Partial<Record<PullRequestPart, string | null>>;
}

/** The columns of `pull_requests` that copy the git host's data. */
export type PullRequestCopy = Pick<
  PullRequestRow,
  | 'url'
  | 'title'
  | 'host_state'
  | 'draft'
  | 'author'
  | 'head_ref'
  | 'head_sha'
  | 'base_ref'
  | 'base_sha'
  | 'changed_files'
  | 'additions'
  | 'deletions'
  | 'commit_count'
  | 'mergeable'
  | 'merge_state'
  | 'commits'
  | 'checks'
  | 'reviews'
> & {
  /** State of the board: the host's state with the draft flag folded in. */
  state: PullRequestState;
  /** Combined state of every check of the head commit. */
  checks_state: ChecksState;
  /** Review state, from the latest decision of each reviewer. */
  review_state: ReviewState;
  /** Whether it merges into its base. */
  mergeability: Mergeability;
  /** Creation time on the host. */
  host_created_at: Date;
  /** Last change on the host. */
  host_updated_at: Date;
  /** When it was closed or merged, or null. */
  closed_at: Date | null;
  /** When it was merged, or null. */
  merged_at: Date | null;
};

/** A check that failed, as an automatic fix prompt names it. */
export interface FailingCheck {
  /** Name of the check run, or context of the commit status. */
  name: string;
  /** What the check says about its failure (title and summary, or description); null when nothing. */
  detail: string | null;
  /** Page of the check; null when it has none or it is not `https`. */
  url: string | null;
}

/** The checks of a head commit, as the DTO lists them and as the automation reads them. */
export interface ChecksOutcome {
  /** Combined state over every check. */
  state: ChecksState;
  /** The checks listed by the DTO: by name, at most `MAX_PULL_REQUEST_CHECKS`. */
  items: PullRequestCheck[];
  /** True while a check is queued or running. */
  pending: boolean;
  /** Every failing check, by name. */
  failing: FailingCheck[];
}

/**
 * Raised when the git host describes a pull request the protocol cannot
 * carry (a page that is not `https`, a commit id that is not one).
 */
export class UnusablePullRequestError extends Error {
  /**
   * Creates the error.
   *
   * @param message - What cannot be represented.
   */
  constructor(message: string) {
    super(message);
    this.name = 'UnusablePullRequestError';
  }
}

/**
 * Returns a link the protocol may carry, or null.
 *
 * @param url - URL reported by the git host.
 * @returns The URL when it is `https` and within the DTO's limit.
 */
function httpsOrNull(url: string | null): string | null {
  return url !== null && HttpsUrlSchema.safeParse(url).success ? url : null;
}

/**
 * Returns a commit id the protocol may carry, or null.
 *
 * @param sha - Commit id reported by the git host.
 * @returns The id when it is a git commit id.
 */
function shaOrNull(sha: string | null): string | null {
  return sha !== null && GitShaSchema.safeParse(sha).success ? sha : null;
}

/**
 * Parses a timestamp of the git host.
 *
 * @param value - ISO 8601 text, or null.
 * @returns The time, or null when absent or not a date.
 */
function timeOrNull(value: string | null): Date | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/**
 * Cuts a name to the DTO's limit.
 *
 * @param name - Login or author name, or null.
 * @returns The name, cut; null stays null.
 */
function nameOrNull(name: string | null): string | null {
  return name === null ? null : cutToLength(name, MAX_NAME_LENGTH);
}

/**
 * Names the repository a session's URL designates on a git host.
 *
 * @remarks
 * Only an `https` URL without credentials whose path is exactly
 * `/owner/name` (a trailing `.git` or `/` aside) names one: that is the
 * shape of a repository on the hosts the server works with. The names keep
 * their case; the host compares them without it.
 *
 * @param repoUrl - Repository URL of the session.
 * @returns The host (lowercase, with its port) and the repository, or null.
 */
export function repositoryOf(repoUrl: string): (RepositoryRef & { host: string }) | null {
  if (repositoryKey(repoUrl) === null) return null;
  const url = URL.parse(repoUrl);
  if (url === null) return null;
  const segments = url.pathname
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .split('/')
    .slice(1);
  const [owner, name] = segments;
  if (segments.length !== 2 || owner === undefined || name === undefined) return null;
  if (!REPOSITORY_NAME_PATTERN.test(owner) || !REPOSITORY_NAME_PATTERN.test(name)) return null;
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return null;
  return { host: url.host, owner, name };
}

/**
 * Tells whether a repository the git host describes is the one a session's
 * URL names: both on the same host.
 *
 * @remarks
 * The server asks its git host for `owner/name` whatever the host of the
 * session's URL. The answer says where that repository lives; another host
 * means the session's repository is not on the configured git host, and
 * nothing of it must be attributed to the session. The path is not
 * compared: a renamed repository answers under its new name.
 *
 * @param repoUrl - Repository URL of the session.
 * @param hostUrl - Web page or clone URL of the repository, from the git host.
 * @returns True when both URLs are on the same host.
 */
export function onSameHost(repoUrl: string, hostUrl: string): boolean {
  const session = URL.parse(repoUrl);
  const host = URL.parse(hostUrl);
  return session !== null && host !== null && session.host === host.host;
}

/**
 * Reads the checks of a head commit: check runs and commit statuses.
 *
 * @param checkRuns - Check runs of the commit, or null when unreadable.
 * @param status - Combined commit status of the commit, or null when unreadable.
 * @returns The DTO's list, the combined state over every check, whether one
 *   still runs, and the failing ones.
 */
export function checksOutcome(
  checkRuns: readonly CheckRun[] | null,
  status: CombinedStatus | null,
): ChecksOutcome {
  const all: (PullRequestCheck & { detail: string | null })[] = [];
  for (const run of checkRuns ?? []) {
    const detail = [run.title, run.summary].filter((part) => part !== null && part !== '');
    all.push({
      name: checkName(run.name),
      state: checkRunState(run.status, run.conclusion),
      url: httpsOrNull(run.url),
      detail: detail.length === 0 ? null : detail.join('\n'),
    });
  }
  for (const item of status?.statuses ?? []) {
    all.push({
      name: checkName(item.context),
      state: commitStatusState(item.state),
      url: httpsOrNull(item.targetUrl),
      detail: item.description === '' ? null : item.description,
    });
  }
  all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const states: CheckState[] = all.map((check) => check.state);
  return {
    state: combineCheckStates(states),
    items: all
      .slice(0, MAX_PULL_REQUEST_CHECKS)
      .map(({ name, state, url }) => ({ name, state, url })),
    pending: states.includes('pending'),
    failing: all
      .filter((check) => check.state === 'failing')
      .map(({ name, detail, url }) => ({ name, detail, url })),
  };
}

/**
 * Brings a check's name within the DTO's limits.
 *
 * @param name - Name reported by the git host.
 * @returns The name, cut; a placeholder when empty.
 */
function checkName(name: string): string {
  const cut = cutToLength(name.trim(), MAX_CHECK_NAME_LENGTH);
  return cut === '' ? '(unnamed check)' : cut;
}

/**
 * Maps the reviews of the git host to the DTO's reviews.
 *
 * @param reviews - Reviews, oldest first.
 * @returns Every review, oldest first, within the DTO's limits.
 */
export function toReviews(reviews: readonly Review[]): PullRequestReview[] {
  return reviews.map((review) => ({
    id: cutToLength(review.id, MAX_NAME_LENGTH),
    source: 'host' as const,
    author: nameOrNull(review.author),
    state: review.state,
    summary: cutToLength(review.body, MAX_REVIEW_EXCERPT_LENGTH),
    commitSha: shaOrNull(review.commitSha),
    submittedAt: timeOrNull(review.submittedAt)?.toISOString() ?? null,
    url: httpsOrNull(review.url),
  }));
}

/**
 * Gives a time to the host's reviews that came without one, so they count.
 *
 * @remarks
 * GitLab keeps one state per reviewer and dates only approvals
 * (`approved_at`); a reviewer who asked for changes has no time, and
 * `decidingReviews` leaves out a review without one. Such a review keeps the
 * time of the stored copy's review with the same id and state, else it gets
 * `now`: when the server first saw it in that state (docs/protocol.md,
 * "Merge requests on GitLab", "Reviews"). Pending reviews keep no time.
 *
 * @param reviews - The reviews just read.
 * @param previous - The reviews of the stored copy.
 * @param now - The database's clock.
 * @returns The reviews, every submitted one with a time.
 */
export function withFirstSeenTimes(
  reviews: readonly PullRequestReview[],
  previous: readonly PullRequestReview[],
  now: Date,
): PullRequestReview[] {
  return reviews.map((review) => {
    if (review.submittedAt !== null || review.state === 'pending' || review.source !== 'host') {
      return review;
    }
    const seen = previous.find(
      (before) =>
        before.source === 'host' &&
        before.id === review.id &&
        before.state === review.state &&
        before.submittedAt !== null,
    );
    return { ...review, submittedAt: seen?.submittedAt ?? now.toISOString() };
  });
}

/**
 * Maps the commits of the git host to the DTO's commits.
 *
 * @param commits - Commits, oldest first.
 * @returns The latest `MAX_PULL_REQUEST_COMMITS` commits, oldest first. A
 *   commit whose id is not a git commit id is left out.
 */
export function toCommits(commits: readonly HostCommit[]): PullRequestCommit[] {
  return commits
    .filter((commit) => shaOrNull(commit.sha) !== null)
    .slice(-MAX_PULL_REQUEST_COMMITS)
    .map((commit) => ({
      sha: commit.sha,
      subject: commitSubject(commit.message),
      authoredAt: timeOrNull(commit.authoredAt)?.toISOString() ?? null,
      authorName: nameOrNull(commit.authorName),
      url: httpsOrNull(commit.url),
    }));
}

/**
 * Builds the stored copy of a pull request from one reading of the git host.
 *
 * @remarks
 * The board's inputs are computed here, from the same reading, with the
 * protocol's functions: `pullRequestStateOf`, `combineCheckStates` (over
 * every check, also beyond the listed ones), `reviewStateOf` (over every
 * review) and `mergeabilityOf`.
 *
 * @param snapshot - What the sync read.
 * @param builtInReviews - Completed built-in reviews of this pull request.
 * @param seen - The stored copy's reviews and the database's clock, to date
 *   the host's reviews that came without a time ({@link withFirstSeenTimes});
 *   null to leave them undated.
 * @returns The copy columns.
 * @throws UnusablePullRequestError when the protocol cannot carry the pull
 *   request: its page is not an `https` URL of at most 500 characters, a
 *   branch has no usable name or commit id, or a date is missing.
 */
export function toPullRequestCopy(
  snapshot: HostSnapshot,
  builtInReviews: readonly BuiltInReview[] = [],
  seen: { previousReviews: readonly PullRequestReview[]; now: Date } | null = null,
): PullRequestCopy {
  const { pull } = snapshot;
  if (!PullRequestUrlSchema.safeParse(pull.url).success) {
    throw new UnusablePullRequestError('The page of the pull request is not an https URL');
  }
  const createdAt = timeOrNull(pull.createdAt);
  const updatedAt = timeOrNull(pull.updatedAt);
  if (createdAt === null || updatedAt === null) {
    throw new UnusablePullRequestError('The pull request has no creation or update time');
  }
  const head = branchOf(pull.head.ref, pull.head.sha);
  const base = branchOf(pull.base.ref, pull.base.sha);
  const reviews =
    seen === null
      ? toReviews(snapshot.reviews)
      : withFirstSeenTimes(toReviews(snapshot.reviews), seen.previousReviews, seen.now);
  if (builtInReviews.length > 0) {
    reviews.push(...builtInReviews);
    reviews.sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''));
  }
  const checks = checksOutcome(snapshot.checkRuns, snapshot.status);
  const mergeState: HostMergeState = pull.mergeability.state;
  return {
    url: pull.url,
    title: pull.title,
    host_state: pull.state,
    draft: pull.draft,
    author: nameOrNull(pull.author),
    head_ref: head.ref,
    head_sha: head.sha,
    base_ref: base.ref,
    base_sha: base.sha,
    changed_files: countOrNull(pull.changedFiles),
    additions: countOrNull(pull.additions),
    deletions: countOrNull(pull.deletions),
    commit_count: countOrNull(pull.commitCount),
    mergeable: pull.mergeability.mergeable,
    merge_state: mergeState,
    commits: toCommits(snapshot.commits),
    checks: checks.items,
    reviews: reviews.slice(-MAX_PULL_REQUEST_REVIEWS),
    state: pullRequestStateOf({ state: pull.state, draft: pull.draft }),
    checks_state: checks.state,
    review_state: reviewStateOf(reviews, { headCommit: head.sha, required: REVIEW_REQUIRED }),
    mergeability: mergeabilityOf({ mergeable: pull.mergeability.mergeable, state: mergeState }),
    host_created_at: createdAt,
    host_updated_at: updatedAt,
    closed_at: timeOrNull(pull.closedAt),
    merged_at: timeOrNull(pull.mergedAt),
  };
}

/**
 * Checks one side of a pull request.
 *
 * @param ref - Branch name.
 * @param sha - Commit the branch points at.
 * @returns The branch.
 * @throws UnusablePullRequestError when the name is empty or too long, or the
 *   commit id is not one.
 */
function branchOf(ref: string, sha: string): { ref: string; sha: string } {
  if (ref === '' || ref.length > MAX_GIT_REF_LENGTH || shaOrNull(sha) === null) {
    throw new UnusablePullRequestError('A branch of the pull request has no usable name or commit');
  }
  return { ref, sha };
}

/**
 * Keeps a count the DTO may carry.
 *
 * @param count - Count reported by the git host, or null.
 * @returns The count when it is a non-negative integer, else null.
 */
function countOrNull(count: number | null): number | null {
  return count !== null && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/**
 * What can happen to a session's pull request that other parts of the server
 * act upon.
 *
 * @remarks
 * `linked`: a pull request is now linked to the session (the first, or
 * another one). `ready`: it was a draft and is now open for review.
 * `head_changed`: its head commit moved. `closed`: it was closed without
 * merging. `merged`: it was merged.
 */
export const PULL_REQUEST_CHANGES = [
  'linked',
  'ready',
  'head_changed',
  'closed',
  'merged',
] as const;

/** A change of a session's pull request, see {@link PULL_REQUEST_CHANGES}. */
export type PullRequestChange = (typeof PULL_REQUEST_CHANGES)[number];

/**
 * Tells what happened to a session's pull request between its stored copy
 * and a new reading.
 *
 * @remarks
 * The one place where these changes are detected. A newly linked pull
 * request reports `linked` and, when it is already closed or merged, that
 * too; `ready` and `head_changed` only compare two readings of the same
 * pull request.
 *
 * @param before - The stored row, before the reading is written.
 * @param number - Number of the pull request just read.
 * @param copy - The copy built from the reading.
 * @returns The changes, in the order of {@link PULL_REQUEST_CHANGES}; empty
 *   when none of them happened.
 */
export function pullRequestChanges(
  before: Pick<PullRequestRow, 'number' | 'state' | 'head_sha'>,
  number: number,
  copy: Pick<PullRequestCopy, 'state' | 'head_sha'>,
): PullRequestChange[] {
  const linked = before.number !== number;
  const changes: PullRequestChange[] = [];
  if (linked) changes.push('linked');
  if (!linked && before.state === 'draft' && copy.state === 'open') changes.push('ready');
  if (!linked && before.head_sha !== null && before.head_sha !== copy.head_sha) {
    changes.push('head_changed');
  }
  if (copy.state === 'closed' && (linked || before.state !== 'closed')) changes.push('closed');
  if (copy.state === 'merged' && (linked || before.state !== 'merged')) changes.push('merged');
  return changes;
}

/**
 * Tells whether a stored copy was built from the same answers as a new
 * reading.
 *
 * @param stored - Validators stored with the copy.
 * @param current - Validators of the new reading.
 * @returns True when the copy has the current format and every part has the
 *   same validator, none of them missing: nothing has to be written.
 */
export function sameValidators(
  stored: StoredValidators,
  current: HostSnapshot['validators'],
): boolean {
  if (stored.version !== PULL_REQUEST_COPY_VERSION) return false;
  return PULL_REQUEST_PARTS.every((part) => {
    const now = current[part];
    const before = stored.parts?.[part];
    // A part that was not read this time keeps what the copy has of it.
    if (now === undefined) return true;
    return now !== null && now === before;
  });
}

/**
 * Builds the validators to store with a copy.
 *
 * @param stored - Validators stored before.
 * @param current - Validators of the reading the copy now reflects.
 * @returns The validators, in the current format. A part that was not read
 *   keeps its stored validator.
 */
export function mergeValidators(
  stored: StoredValidators,
  current: HostSnapshot['validators'],
): StoredValidators {
  const kept = stored.version === PULL_REQUEST_COPY_VERSION ? (stored.parts ?? {}) : {};
  return { version: PULL_REQUEST_COPY_VERSION, parts: { ...kept, ...current } };
}

/**
 * Tells whether a stored row already holds a copy.
 *
 * @remarks
 * Used when the validators differ or are missing (a host without ETags, a
 * new format): the copy is written again, but only a copy that really
 * differs counts as a change of the pull request.
 *
 * @param row - The stored row.
 * @param copy - The copy built from a new reading.
 * @returns True when every copied column has the same value.
 */
export function sameCopy(row: PullRequestRow, copy: PullRequestCopy): boolean {
  return (Object.keys(copy) as (keyof PullRequestCopy)[]).every((column) =>
    sameValue(row[column], copy[column]),
  );
}

/**
 * Structural equality of column values: dates by their time, JSON values
 * ignoring key order (Postgres `jsonb` does not keep it).
 *
 * @param a - First value.
 * @param b - Second value.
 * @returns True when equal.
 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key) =>
      sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  );
}

/** The columns a session read joins from `pull_requests` for the summary. */
export interface PullRequestSummaryColumns {
  /** Number of the linked pull request, or null. */
  pr_number: number | null;
  /** Its page. */
  pr_url: string | null;
  /** Its state on the board. */
  pr_state: PullRequestState | null;
  /** Combined checks state. */
  pr_checks_state: ChecksState | null;
  /** Review state. */
  pr_review_state: ReviewState | null;
  /** Whether it merges into its base. */
  pr_mergeability: Mergeability | null;
  /** True while an automatic fix runs. */
  pr_auto_fix_in_progress: boolean | null;
}

/**
 * Builds `SessionSummary.pullRequest` from the joined columns.
 *
 * @param row - The columns of the session's `pull_requests` row, null when it has none.
 * @returns The pull request of the sidebar and the board, or null when none is linked.
 */
export function toSessionPullRequestSummary(
  row: PullRequestSummaryColumns,
): SessionPullRequest | null {
  if (
    row.pr_number === null ||
    row.pr_url === null ||
    row.pr_state === null ||
    row.pr_checks_state === null ||
    row.pr_review_state === null ||
    row.pr_mergeability === null
  ) {
    return null;
  }
  return {
    number: row.pr_number,
    url: row.pr_url,
    state: row.pr_state,
    checks: row.pr_checks_state,
    review: row.pr_review_state,
    mergeable: row.pr_mergeability,
    autoFixInProgress: row.pr_auto_fix_in_progress ?? false,
  };
}

/**
 * Builds the `PullRequestDetail` of the Info panel from a stored row.
 *
 * @param row - The session's `pull_requests` row.
 * @returns The DTO, or null when no pull request is linked or its copy is
 *   not complete yet.
 */
export function toPullRequestDetail(row: PullRequestRow): PullRequestDetail | null {
  const host = GitHostSchema.safeParse(row.host);
  if (
    !host.success ||
    row.number === null ||
    row.repo_owner === null ||
    row.repo_name === null ||
    row.url === null ||
    row.state === null ||
    row.checks_state === null ||
    row.review_state === null ||
    row.mergeability === null ||
    row.head_ref === null ||
    row.head_sha === null ||
    row.base_ref === null ||
    row.base_sha === null ||
    row.host_created_at === null ||
    row.host_updated_at === null ||
    row.synced_at === null
  ) {
    return null;
  }
  return {
    host: host.data,
    repository: { owner: row.repo_owner, name: row.repo_name },
    number: row.number,
    url: row.url,
    title: row.title ?? '',
    state: row.state,
    draft: row.draft ?? false,
    author: row.author,
    head: { ref: row.head_ref, sha: row.head_sha },
    base: { ref: row.base_ref, sha: row.base_sha },
    changedFiles: row.changed_files,
    additions: row.additions,
    deletions: row.deletions,
    commitCount: row.commit_count,
    commits: row.commits,
    checks: { state: row.checks_state, items: row.checks },
    reviews: { state: row.review_state, items: row.reviews },
    mergeability: { state: row.mergeability, hostState: row.merge_state ?? 'unknown' },
    autoFixInProgress: row.auto_fix_in_progress,
    createdAt: row.host_created_at.toISOString(),
    updatedAt: row.host_updated_at.toISOString(),
    closedAt: row.closed_at?.toISOString() ?? null,
    mergedAt: row.merged_at?.toISOString() ?? null,
    syncedAt: row.synced_at.toISOString(),
  };
}
