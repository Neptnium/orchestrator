import { z } from 'zod';
import {
  type BoardTone,
  type ChecksState,
  ChecksStateSchema,
  type Mergeability,
  MergeabilitySchema,
  type PullRequestState,
  PullRequestStateSchema,
  PullRequestUrlSchema,
  type ReviewState,
  ReviewStateSchema,
  type SessionPullRequest,
} from './board.js';
import { HttpsUrlSchema, TimestampSchema } from './common.js';
import { GitCommitSummarySchema, GitRefTextSchema, GitShaSchema } from './git.js';
import { RenderedMarkdownSchema } from './rendered-markdown.js';
import {
  SOURCE_CONTROL_PROVIDER_PROFILES,
  SOURCE_CONTROL_PROVIDERS,
  sourceControlRepositoryOf,
  type SourceControlRepository,
} from './source-control.js';

/*
 * Pull requests: the change requests of source control (GitHub's pull
 * requests, GitLab's merge requests). The full DTO of the Info panel, built
 * by the server from what the provider of the session's repository returns
 * (`GitHostProvider`, see docs/protocol.md, "Source control"), and the
 * request to open one. The sidebar and the board keep the minimal
 * `SessionPullRequest` of `board.ts`; {@link toSessionPullRequest} maps the
 * full DTO onto it, so both always agree.
 */

/** Longest pull request title, in characters (the git host's limit). */
export const MAX_PULL_REQUEST_TITLE_LENGTH = 256;

/** Longest pull request description, in characters (the git host's limit). */
export const MAX_PULL_REQUEST_BODY_LENGTH = 65_536;

/**
 * Providers a pull request (a change request) can live on: the source
 * control providers of `source-control.ts`, under the name this field had
 * when GitHub was the only one.
 *
 * @remarks
 * `gitlab` was added with source control connections: a client that only
 * knew `github` fails to parse a GitLab merge request, which only a server
 * with a GitLab connection sends, and the web app ships with its server. A
 * later provider is added here the same way.
 */
export const GIT_HOSTS = SOURCE_CONTROL_PROVIDERS;

/** Schema of a git host. */
export const GitHostSchema = z.enum(GIT_HOSTS);

/** A git host, see {@link GIT_HOSTS}. */
export type GitHost = z.infer<typeof GitHostSchema>;

/** Names of the git hosts, as buttons show them ("View on GitHub"). */
export const GIT_HOST_LABELS: Readonly<Record<GitHost, string>> = {
  github: SOURCE_CONTROL_PROVIDER_PROFILES.github.label,
  gitlab: SOURCE_CONTROL_PROVIDER_PROFILES.gitlab.label,
};

/**
 * How a pull request came to be linked to a session.
 *
 * @remarks
 * `agent`: the server opened it on the agent's request
 * (`pull_request.requested`). `user`: the server opened it on the user's
 * request (`POST /api/sessions/:id/pull-request`). `detected`: it already
 * existed on the git host for the session's branch, opened outside the
 * product or found when a request met it.
 */
export const PULL_REQUEST_LINK_ORIGINS = ['agent', 'user', 'detected'] as const;

/** Schema of a pull request link origin. */
export const PullRequestLinkOriginSchema = z.enum(PULL_REQUEST_LINK_ORIGINS);

/** How a pull request came to be linked, see {@link PULL_REQUEST_LINK_ORIGINS}. */
export type PullRequestLinkOrigin = z.infer<typeof PullRequestLinkOriginSchema>;

/**
 * Why a pull request could not be opened.
 *
 * @remarks
 * - `not_configured`: the server has no git host for the repository.
 * - `no_branch`: the session has no branch, or the branch is not on the git
 *   host yet (nothing was pushed).
 * - `repository_unavailable`: the server's identity on the git host cannot
 *   see the repository.
 * - `forbidden`: the session may not open a pull request (only a worker
 *   does), or the git host refuses the permission.
 * - `rejected`: the git host refused the pull request (no commit between
 *   base and head, an invalid title); the message carries its reason.
 * - `rate_limited`: the git host's rate limit.
 * - `host_unavailable`: the git host failed or did not answer.
 * - `internal`: anything else.
 */
export const PULL_REQUEST_ERROR_CODES = [
  'not_configured',
  'no_branch',
  'repository_unavailable',
  'forbidden',
  'rejected',
  'rate_limited',
  'host_unavailable',
  'internal',
] as const;

/** Schema of a pull request error code. */
export const PullRequestErrorCodeSchema = z.enum(PULL_REQUEST_ERROR_CODES);

/** A pull request error code, see {@link PULL_REQUEST_ERROR_CODES}. */
export type PullRequestErrorCode = z.infer<typeof PullRequestErrorCodeSchema>;

/** HTTP status of each pull request error code, for `POST /api/sessions/:id/pull-request`. */
export const PULL_REQUEST_ERROR_HTTP_STATUS: Readonly<Record<PullRequestErrorCode, number>> = {
  not_configured: 501,
  no_branch: 409,
  repository_unavailable: 422,
  forbidden: 403,
  rejected: 422,
  rate_limited: 429,
  host_unavailable: 502,
  internal: 500,
};

/** Longest message of a pull request error, in characters. */
export const MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH = 1000;

/**
 * How long the runner's tool waits for the answer to a
 * `pull_request.requested`, in milliseconds. It then tells the agent that
 * the outcome is not known yet; the answer, when it comes, is still written
 * to the log (`pull_request.linked` or `pull_request.failed`).
 */
export const PULL_REQUEST_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Schema of `POST /api/sessions/:id/pull-request`: the user asks the server
 * to open a pull request for the session's branch.
 *
 * @remarks
 * The head is always the session's branch and the base the project's
 * default branch: the body cannot name another. Answered with the
 * {@link PullRequestDetailSchema}: 201 when opened, 200 when the branch
 * already had an open pull request (which is then linked). Errors carry a
 * code of {@link PULL_REQUEST_ERROR_CODES}.
 */
export const OpenPullRequestRequestSchema = z.object({
  title: z.string().trim().min(1).max(MAX_PULL_REQUEST_TITLE_LENGTH),
  body: z.string().max(MAX_PULL_REQUEST_BODY_LENGTH).default(''),
  draft: z.boolean().default(false),
});

/** Body of `POST /api/sessions/:id/pull-request`. */
export type OpenPullRequestRequest = z.input<typeof OpenPullRequestRequestSchema>;

/**
 * States of one check of a pull request.
 *
 * @remarks
 * `pending`: queued or running. `passing`: succeeded. `failing`: failed,
 * timed out, was cancelled, needs an action, or ended with a result the
 * server does not know (never counted as a success). `skipped`: skipped or
 * neutral; it neither fails nor holds the pull request.
 */
export const CHECK_STATES = ['pending', 'passing', 'failing', 'skipped'] as const;

/** Schema of a check state. */
export const CheckStateSchema = z.enum(CHECK_STATES);

/** State of one check, see {@link CHECK_STATES}. */
export type CheckState = z.infer<typeof CheckStateSchema>;

/**
 * Maps a check run of the git host to a check state.
 *
 * @param status - Progress of the run.
 * @param conclusion - Its result once completed (`success`, `failure`,
 *   `neutral`, `cancelled`, `skipped`, `timed_out`, `action_required`,
 *   `stale`, `unknown`), otherwise null.
 * @returns `pending` until completed; then `passing` for `success`,
 *   `skipped` for `skipped` and `neutral`, and `failing` for anything else.
 */
export function checkRunState(
  status: 'queued' | 'in_progress' | 'completed',
  conclusion: string | null,
): CheckState {
  if (status !== 'completed') return 'pending';
  if (conclusion === 'success') return 'passing';
  return conclusion === 'skipped' || conclusion === 'neutral' ? 'skipped' : 'failing';
}

/**
 * Maps a commit status of the git host to a check state.
 *
 * @param state - State the status context reported.
 * @returns `pending`, `passing` for `success`, `failing` for `failure` and `error`.
 */
export function commitStatusState(state: 'success' | 'failure' | 'error' | 'pending'): CheckState {
  if (state === 'pending') return 'pending';
  return state === 'success' ? 'passing' : 'failing';
}

/**
 * Combines the states of a pull request's checks into the state the board
 * uses.
 *
 * @param states - State of every check on the head commit.
 * @returns `none` without checks, `failing` when one failed, else `pending`
 *   when one is still running, else `passing`.
 */
export function combineCheckStates(states: readonly CheckState[]): ChecksState {
  if (states.length === 0) return 'none';
  if (states.includes('failing')) return 'failing';
  return states.includes('pending') ? 'pending' : 'passing';
}

/** Most checks one pull request DTO lists. */
export const MAX_PULL_REQUEST_CHECKS = 200;

/** Schema of one check of a pull request: a check run or a commit status of its head commit. */
export const PullRequestCheckSchema = z.object({
  /** Name of the check run, or context of the commit status. */
  name: z.string().min(1).max(255),
  state: CheckStateSchema,
  /** Page of the check, or null. */
  url: HttpsUrlSchema.nullable(),
});

/** One check of a pull request. */
export type PullRequestCheck = z.infer<typeof PullRequestCheckSchema>;

/**
 * States of one review of a pull request.
 *
 * @remarks
 * `approved` and `changes_requested` decide. `commented` says nothing about
 * merging. `dismissed`: a decision that no longer counts. `pending`: not
 * submitted yet.
 */
export const PULL_REQUEST_REVIEW_STATES = [
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
  'pending',
] as const;

/** Schema of the state of one review. */
export const PullRequestReviewStateSchema = z.enum(PULL_REQUEST_REVIEW_STATES);

/** State of one review, see {@link PULL_REQUEST_REVIEW_STATES}. */
export type PullRequestReviewState = z.infer<typeof PullRequestReviewStateSchema>;

/**
 * Where a review comes from: `host` for a review written on the git host,
 * `built_in` for a completed review run of the product.
 */
export const PULL_REQUEST_REVIEW_SOURCES = ['host', 'built_in'] as const;

/** Longest review summary a pull request DTO carries, in characters; longer ones are cut. */
export const MAX_REVIEW_EXCERPT_LENGTH = 2000;

/** Most reviews one pull request DTO lists (the latest ones). */
export const MAX_PULL_REQUEST_REVIEWS = 100;

/** Schema of one review of a pull request. */
export const PullRequestReviewSchema = z.object({
  /** The git host's review id, or the id of the review run. */
  id: z.string().min(1).max(200),
  source: z.enum(PULL_REQUEST_REVIEW_SOURCES),
  /**
   * Who reviewed: the login on the git host, or the label of the reviewer
   * agent for a built-in review ("Opus 5.5 (1M context)"); null when unknown.
   */
  author: z.string().max(200).nullable(),
  state: PullRequestReviewStateSchema,
  /** The review's text, cut to {@link MAX_REVIEW_EXCERPT_LENGTH}; empty when it has none. */
  summary: z.string().max(MAX_REVIEW_EXCERPT_LENGTH),
  /** Commit that was reviewed, or null when unknown. */
  commitSha: GitShaSchema.nullable(),
  /** When it was submitted; null while pending. */
  submittedAt: TimestampSchema.nullable(),
  /** Page of the review on the git host, or null. */
  url: HttpsUrlSchema.nullable(),
});

/** One review of a pull request. */
export type PullRequestReview = z.infer<typeof PullRequestReviewSchema>;

/** The fields of a review {@link decidingReviews} reads. */
export type ReviewDecisionInput = Pick<
  PullRequestReview,
  'id' | 'source' | 'author' | 'state' | 'commitSha' | 'submittedAt'
>;

/**
 * Keeps the reviews that decide a pull request's review state: the latest
 * decision of each reviewer.
 *
 * @remarks
 * Per reviewer (same source and author; a review without author stands
 * alone), the latest submitted review among `approved`, `changes_requested`
 * and `dismissed` wins, and a `dismissed` one means no decision. `commented`
 * and `pending` reviews change nothing. A built-in review only counts for
 * the commit it reviewed: one of an older head commit is left out, since the
 * code changed after it. Reviews of the git host count whatever their
 * commit, as on the host.
 *
 * @param reviews - Reviews of the pull request, any order.
 * @param headCommit - Current head commit of the pull request.
 * @returns The deciding reviews, oldest first.
 */
export function decidingReviews<T extends ReviewDecisionInput>(
  reviews: readonly T[],
  headCommit: string,
): T[] {
  const latest = new Map<string, T>();
  const submitted = reviews
    .filter(
      (review) =>
        review.submittedAt !== null &&
        (review.state === 'approved' ||
          review.state === 'changes_requested' ||
          review.state === 'dismissed') &&
        (review.source === 'host' || review.commitSha === headCommit),
    )
    .sort((a, b) => Date.parse(a.submittedAt ?? '') - Date.parse(b.submittedAt ?? ''));
  for (const review of submitted) {
    const reviewer = `${review.source}:${review.author ?? `#${review.id}`}`;
    latest.delete(reviewer);
    latest.set(reviewer, review);
  }
  return [...latest.values()].filter((review) => review.state !== 'dismissed');
}

/**
 * Computes the review state of a pull request from its reviews.
 *
 * @param reviews - Reviews of the pull request, any order.
 * @param options - `headCommit`: current head commit. `required`: whether
 *   the project needs a review before merging.
 * @returns `changes_requested` when a deciding review asks for changes, else
 *   `approved` when one approves, else `required` or `none`.
 */
export function reviewStateOf(
  reviews: readonly ReviewDecisionInput[],
  options: { headCommit: string; required: boolean },
): ReviewState {
  const deciding = decidingReviews(reviews, options.headCommit);
  if (deciding.some((review) => review.state === 'changes_requested')) return 'changes_requested';
  if (deciding.some((review) => review.state === 'approved')) return 'approved';
  return options.required ? 'required' : 'none';
}

/**
 * What the git host says about merging a pull request.
 *
 * @remarks
 * `clean`: can be merged now. `unstable`: no conflict, but a check failed
 * or runs. `blocked`: a rule of the repository (required review or check)
 * forbids the merge. `behind`: the head branch must be updated with its
 * base first. `conflicting`: conflicts with the base. `draft`: it is a
 * draft. `unknown`: not computed yet.
 */
export const HOST_MERGE_STATES = [
  'clean',
  'unstable',
  'blocked',
  'behind',
  'conflicting',
  'draft',
  'unknown',
] as const;

/** Schema of the git host's merge state. */
export const HostMergeStateSchema = z.enum(HOST_MERGE_STATES);

/** The git host's merge state, see {@link HOST_MERGE_STATES}. */
export type HostMergeState = z.infer<typeof HostMergeStateSchema>;

/**
 * Maps the git host's state and draft flag to the pull request state of the
 * board.
 *
 * @param host - `state` (`merged` is a closed pull request whose commits
 *   reached the base) and `draft` of the host's pull request.
 * @returns `draft` for an open draft, else the host's state.
 */
export function pullRequestStateOf(host: {
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
}): PullRequestState {
  return host.state === 'open' && host.draft ? 'draft' : host.state;
}

/**
 * Maps the git host's mergeability to the one of the board.
 *
 * @param host - `mergeable` (null while the host computes it) and merge state.
 * @returns `conflicting` when the host reports conflicts, `mergeable` when
 *   it reports none, else `unknown`.
 */
export function mergeabilityOf(host: {
  mergeable: boolean | null;
  state: HostMergeState;
}): Mergeability {
  if (host.mergeable === false || host.state === 'conflicting') return 'conflicting';
  return host.mergeable === true ? 'mergeable' : 'unknown';
}

/** Schema of a numeric identifier of the provider (a project, a pipeline), as text. */
const ProviderNumericIdSchema = z.string().regex(/^\d{1,20}$/, 'Expected a numeric id');

/**
 * Schema of where the checks of a pull request are read: the provider
 * reports it with the pull request (`getPullRequest`), and its check lookup
 * receives it back (`listPullRequestChecks`), so the checks always belong to
 * that pull request, never to whatever else ran on a commit.
 *
 * @remarks
 * - `commit` (GitHub): the check runs and commit statuses of the head
 *   commit `sha`.
 * - `pipeline` (GitLab): the merge request's head pipeline: its project
 *   (`projectId`, where the pipeline runs), `pipelineId`, and `sha`, the
 *   commit the pipeline ran on. For a merged-results pipeline, that commit
 *   is a temporary merge commit, not the head of the source branch.
 * - `none`: nothing ran for the pull request yet (no head pipeline, or one
 *   the connection's user cannot see): no checks.
 *
 * Server-side: a field of the provider's pull request and the input of its
 * check lookup, not of a REST body. See docs/protocol.md, "The server
 * side".
 */
export const PullRequestChecksSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('commit'), sha: GitShaSchema }),
  z.object({
    kind: z.literal('pipeline'),
    projectId: ProviderNumericIdSchema,
    pipelineId: ProviderNumericIdSchema,
    sha: GitShaSchema,
  }),
  z.object({ kind: z.literal('none') }),
]);

/** Where the checks of a pull request are read, see {@link PullRequestChecksSourceSchema}. */
export type PullRequestChecksSource = z.infer<typeof PullRequestChecksSourceSchema>;

/** Most commits one pull request DTO lists (the git host lists no more). */
export const MAX_PULL_REQUEST_COMMITS = 250;

/** Schema of one commit of a pull request. */
export const PullRequestCommitSchema = GitCommitSummarySchema.extend({
  /** Author name recorded in the commit, or null. */
  authorName: z.string().max(200).nullable(),
  /** Page of the commit on the git host, or null. */
  url: HttpsUrlSchema.nullable(),
});

/** One commit of a pull request. */
export type PullRequestCommit = z.infer<typeof PullRequestCommitSchema>;

/** Schema of one side of a pull request: a branch and the commit it points at. */
export const PullRequestBranchSchema = z.object({
  /** Branch name, as the git host reports it. */
  ref: GitRefTextSchema,
  sha: GitShaSchema,
});

/**
 * Schema of a session's pull request, as the Info panel shows it:
 * `GET /api/sessions/:id/pull-request` and the `pull-request` frame of the
 * session stream.
 *
 * @remarks
 * A copy of what the git host says, kept in Postgres and refreshed by the
 * server (`syncedAt`); the browser never talks to the host. It carries
 * links, names and counts, never a credential. Every value is explicit:
 * null means the host did not report it. `state` folds the draft
 * flag in, as on the board; `draft` stays true for a draft that was closed.
 * `checks.state`, `reviews.state` and `mergeability.state` are the board's
 * inputs ({@link toSessionPullRequest}); the server computes them with
 * {@link combineCheckStates} (over every check, also beyond the listed
 * ones), {@link reviewStateOf} and {@link mergeabilityOf}.
 */
export const PullRequestDetailSchema = z
  .object({
    host: GitHostSchema,
    /** Repository holding the pull request. */
    repository: z.object({ owner: z.string().min(1), name: z.string().min(1) }),
    /** Number in its repository. */
    number: z.int().min(1),
    /** Page of the pull request; the same schema as in `SessionPullRequest`. */
    url: PullRequestUrlSchema,
    title: z.string(),
    state: PullRequestStateSchema,
    /** True while marked as not ready for review. */
    draft: z.boolean(),
    /** Login of the account that opened it, or null. */
    author: z.string().max(200).nullable(),
    head: PullRequestBranchSchema,
    base: PullRequestBranchSchema,
    /** Files changed, or null. */
    changedFiles: z.int().min(0).nullable(),
    /** Lines added, or null. */
    additions: z.int().min(0).nullable(),
    /** Lines removed, or null. */
    deletions: z.int().min(0).nullable(),
    /** Number of commits, or null. */
    commitCount: z.int().min(0).nullable(),
    /** Commits, oldest first, at most {@link MAX_PULL_REQUEST_COMMITS}. */
    commits: z.array(PullRequestCommitSchema).max(MAX_PULL_REQUEST_COMMITS),
    checks: z.object({
      state: ChecksStateSchema,
      /** Checks of the head commit, by name. */
      items: z.array(PullRequestCheckSchema).max(MAX_PULL_REQUEST_CHECKS),
    }),
    reviews: z.object({
      state: ReviewStateSchema,
      /** Reviews, oldest first; built-in review runs included. */
      items: z.array(PullRequestReviewSchema).max(MAX_PULL_REQUEST_REVIEWS),
    }),
    mergeability: z.object({
      state: MergeabilitySchema,
      /** The reason, as the git host gives it. */
      hostState: HostMergeStateSchema,
    }),
    /** True while an automatic fix runs, see `activeAutoFix`. */
    autoFixInProgress: z.boolean(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    /** When it was closed or merged, or null. */
    closedAt: TimestampSchema.nullable(),
    /** When it was merged, or null. */
    mergedAt: TimestampSchema.nullable(),
    /** When the server last read it from the git host. */
    syncedAt: TimestampSchema,
  })
  .refine(
    (pr) => (pr.state === 'draft' ? pr.draft : pr.state !== 'open' || !pr.draft),
    'An open pull request is in the draft state exactly when it is a draft',
  );

/** A session's pull request, see {@link PullRequestDetailSchema}. */
export type PullRequestDetail = z.infer<typeof PullRequestDetailSchema>;

/** Most links accepted in one chat preview request. */
export const MAX_PULL_REQUEST_LOOKUPS = 10;

/** Longest canonical link sent in a chat preview request. */
const MAX_LOOKUP_URL_LENGTH = 512;

/** Identity and canonical lookup URL of a GitHub pull request or GitLab merge request. */
export interface PullRequestLink {
  provider: GitHost;
  origin: string;
  repository: SourceControlRepository;
  number: number;
  url: string;
}

/**
 * Compares a repository web link with the session's configured repository.
 * @param link - Parsed document link identity.
 * @param repoUrl - Session repository URL.
 * @returns Whether both links refer to the same host and repository.
 */
export function repositoryDocumentMatches(
  link: Pick<PullRequestLink, 'provider' | 'origin' | 'repository'>,
  repoUrl: string,
): boolean {
  const url = URL.parse(repoUrl);
  if (url === null || url.origin !== link.origin) return false;
  const repository = sourceControlRepositoryOf(link.provider, url.host, repoUrl);
  return (
    repository !== null &&
    repository.owner.toLowerCase() === link.repository.owner.toLowerCase() &&
    repository.name.toLowerCase() === link.repository.name.toLowerCase()
  );
}

/** Requested PR number, omitted to read the session's own pull request. */
export const PullRequestDocumentNumberSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int().positive())
  .optional();

/**
 * Parses the web page of a pull or merge request, including self-hosted providers.
 * The page still has to match a readable project's repository before lookup.
 * @param href - A link from chat.
 * @returns The request identity, with query and fragment removed from the lookup URL, or null.
 */
export function parsePullRequestLink(href: string): PullRequestLink | null {
  if (href.length > MAX_LOOKUP_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  const merge = /^(\/.+)\/-\/merge_requests\/([1-9]\d*)\/?$/.exec(url.pathname);
  const match = merge ?? /^(\/[^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  const repoPath = match?.[1];
  if (repoPath === undefined) return null;
  const number = Number(match?.[2]);
  if (!Number.isSafeInteger(number)) return null;
  const provider = merge === null ? 'github' : 'gitlab';
  const repository = sourceControlRepositoryOf(provider, url.host, url.origin + repoPath);
  if (repository === null) return null;
  const suffix = provider === 'github' ? 'pull' : '-/merge_requests';
  return {
    provider,
    origin: url.origin,
    repository,
    number,
    url: `${url.origin}${repoPath}/${suffix}/${number}`,
  };
}

/** Query field `url` of the project-scoped pull request lookup, accepted once or repeated. */
export const PullRequestLookupUrlsSchema = z.preprocess(
  (value) => (typeof value === 'string' ? [value] : value),
  z
    .array(
      z
        .string()
        .max(MAX_LOOKUP_URL_LENGTH)
        .refine(
          (url) => parsePullRequestLink(url) !== null,
          'Expected a pull or merge request link',
        ),
    )
    .min(1)
    .max(MAX_PULL_REQUEST_LOOKUPS),
);

/** Most individual checks displayed in the chat card. */
export const MAX_PULL_REQUEST_PREVIEW_CHECKS = 8;

/** Small, read-only snapshot for a chat chip; null check or review states mean unavailable. */
export const PullRequestPreviewSchema = z.object({
  title: z.string().max(MAX_PULL_REQUEST_TITLE_LENGTH),
  state: PullRequestStateSchema,
  head: GitRefTextSchema,
  base: GitRefTextSchema,
  author: PullRequestDetailSchema.shape.author,
  checks: z
    .object({
      state: ChecksStateSchema,
      items: z
        .array(PullRequestCheckSchema.pick({ name: true, state: true }))
        .max(MAX_PULL_REQUEST_PREVIEW_CHECKS),
    })
    .nullable(),
  reviewState: ReviewStateSchema.nullable(),
  updatedAt: TimestampSchema,
});

/** A pull request's metadata in a chat card. */
export type PullRequestPreview = z.infer<typeof PullRequestPreviewSchema>;

/** Results of the project lookup, in request order; a refused or missing PR has a null preview. */
export const PullRequestLookupSchema = z
  .array(PullRequestPreviewSchema.nullable())
  .max(MAX_PULL_REQUEST_LOOKUPS);

/**
 * Reduces the full pull request to what the sidebar and the board keep
 * (`SessionSummary.pullRequest`).
 *
 * @param pr - The full pull request.
 * @returns Its number, page and the inputs of `deriveBoardPlacement`.
 */
export function toSessionPullRequest(
  pr: Pick<
    PullRequestDetail,
    'number' | 'url' | 'state' | 'checks' | 'reviews' | 'mergeability' | 'autoFixInProgress'
  >,
): SessionPullRequest {
  return {
    number: pr.number,
    url: pr.url,
    state: pr.state,
    checks: pr.checks.state,
    review: pr.reviews.state,
    mergeable: pr.mergeability.state,
    autoFixInProgress: pr.autoFixInProgress,
  };
}

/**
 * Whether a pull request can merge now.
 *
 * @remarks
 * `checking`: the answer is not known yet (checks run, or the host still
 * computes mergeability). `blocked`: something must happen first, see the
 * reason. `ready`: nothing holds it.
 */
export const MERGE_READINESS_STATES = [
  'merged',
  'closed',
  'draft',
  'checking',
  'blocked',
  'ready',
] as const;

/** Whether a pull request can merge now, see {@link MERGE_READINESS_STATES}. */
export type MergeReadinessState = (typeof MERGE_READINESS_STATES)[number];

/**
 * What blocks a merge.
 *
 * @remarks
 * `checks_failing`, `conflicts`, `changes_requested`, `review_required`:
 * from the board's inputs. `behind` (the head must be updated with its
 * base) and `host_rule` (a rule of the repository the server cannot name)
 * come from the git host's merge state.
 */
export const MERGE_BLOCK_REASONS = [
  'checks_failing',
  'conflicts',
  'changes_requested',
  'review_required',
  'behind',
  'host_rule',
] as const;

/** What blocks a merge, see {@link MERGE_BLOCK_REASONS}. */
export type MergeBlockReason = (typeof MERGE_BLOCK_REASONS)[number];

/** The merge row of the pull request card, from {@link mergeReadiness}. */
export interface MergeReadiness {
  /** Whether it can merge. */
  state: MergeReadinessState;
  /** What blocks it, when `blocked`; null otherwise. */
  reason: MergeBlockReason | null;
  /** Row title ("Ready to merge"). */
  label: string;
  /** Line under it. */
  explanation: string;
  /** Colour family, as for board states. */
  tone: BoardTone;
}

/**
 * Computes the merge row of the pull request card: mergeability with its
 * reason.
 *
 * @remarks
 * For an open pull request, the first that applies, in the order the board
 * uses: a failing check, conflicts, an answer still pending (checks running
 * or mergeability unknown), changes requested, a required review, then the
 * git host's own reasons (`behind`, `blocked`), else ready.
 *
 * @param pr - State, checks, review and mergeability, as on the board.
 * @param hostState - The git host's merge state, when known.
 * @returns State, reason, texts and colour family.
 */
export function mergeReadiness(
  pr: Pick<SessionPullRequest, 'state' | 'checks' | 'review' | 'mergeable'>,
  hostState: HostMergeState = 'unknown',
): MergeReadiness {
  const blocked = (
    reason: MergeBlockReason,
    explanation: string,
    label = 'Not mergeable yet',
    tone: BoardTone = 'attention',
  ): MergeReadiness => ({ state: 'blocked', reason, label, explanation, tone });
  switch (pr.state) {
    case 'merged':
      return {
        state: 'merged',
        reason: null,
        label: 'Merged',
        explanation: 'This pull request was merged.',
        tone: 'success',
      };
    case 'closed':
      return {
        state: 'closed',
        reason: null,
        label: 'Closed',
        explanation: 'This pull request was closed without merging.',
        tone: 'neutral',
      };
    case 'draft':
      return {
        state: 'draft',
        reason: null,
        label: 'Draft',
        explanation: 'Mark this pull request as ready for review to merge it.',
        tone: 'neutral',
      };
    case 'open':
      break;
  }
  if (pr.checks === 'failing') {
    return blocked('checks_failing', 'A check failed.', 'Not mergeable yet', 'danger');
  }
  if (pr.mergeable === 'conflicting') {
    return blocked(
      'conflicts',
      'This branch has conflicts with its base branch.',
      'Not mergeable',
      'danger',
    );
  }
  if (pr.checks === 'pending' || pr.mergeable === 'unknown') {
    return {
      state: 'checking',
      reason: null,
      label: 'Checking merge readiness',
      explanation: 'Waiting for the latest checks and review state.',
      tone: 'neutral',
    };
  }
  if (pr.review === 'changes_requested') {
    return blocked('changes_requested', 'A review requested changes.');
  }
  if (pr.review === 'required') {
    return blocked(
      'review_required',
      'A required review must be completed before this PR can merge.',
    );
  }
  if (hostState === 'behind') {
    return blocked('behind', 'The branch must be updated with its base branch first.');
  }
  if (hostState === 'blocked') {
    return blocked('host_rule', 'A rule of the repository blocks the merge.');
  }
  const checked = pr.checks === 'passing';
  const approved = pr.review === 'approved';
  return {
    state: 'ready',
    reason: null,
    label: 'Ready to merge',
    explanation: checked
      ? approved
        ? 'All required checks pass and the review is approved.'
        : 'All checks pass.'
      : approved
        ? 'The review is approved.'
        : 'No check or review is required.',
    tone: 'success',
  };
}

/** Most changed files a pull request document lists. */
export const MAX_PULL_REQUEST_DOCUMENT_FILES = 300;

/** Longest pull request description kept in a document; a longer one is cut. */
export const MAX_PULL_REQUEST_DOCUMENT_BODY = 65_536;

/** How a pull request changes a file. */
export const PullRequestFileStatusSchema = z.enum(['added', 'modified', 'removed', 'renamed']);

/** How a pull request changes a file. */
export type PullRequestFileStatus = z.infer<typeof PullRequestFileStatusSchema>;

/** One file a pull request changes, as the git host lists it. */
export const PullRequestFileSchema = z.object({
  /** Path after the change (the old path of a removed file). */
  path: z.string().min(1).max(4096),
  /** Path before a rename; null otherwise. */
  previousPath: z.string().min(1).max(4096).nullable(),
  /** Kind of change. */
  status: PullRequestFileStatusSchema,
  /** Lines added; null when the host does not say. */
  additions: z.int().min(0).nullable(),
  /** Lines removed; null when the host does not say. */
  deletions: z.int().min(0).nullable(),
});

/** One changed file of a pull request document. */
export type PullRequestFile = z.infer<typeof PullRequestFileSchema>;

/**
 * What the pull request view needs beyond the stored {@link PullRequestDetail}:
 * its description and changed files, read live from the git host
 * (`GET /api/sessions/:id/pull-request/document`) and cached briefly.
 */
export const PullRequestDocumentSchema = z.object({
  /** Number within the repository (the stored pull request's). */
  number: z.int().min(1),
  /** Web page of the pull request. */
  url: PullRequestUrlSchema,
  /** Markdown description, cut at {@link MAX_PULL_REQUEST_DOCUMENT_BODY}; empty when none. */
  body: z.string().max(MAX_PULL_REQUEST_DOCUMENT_BODY),
  /**
   * What the git host's own rendering resolved in `body` (GitHub only).
   * Absent for the other hosts and from older servers.
   */
  rendered: RenderedMarkdownSchema.optional(),
  /** Changed files in the host's order; null when the connection cannot list them. */
  files: z.array(PullRequestFileSchema).max(MAX_PULL_REQUEST_DOCUMENT_FILES).nullable(),
  /** True when the pull request changes more files than {@link MAX_PULL_REQUEST_DOCUMENT_FILES}. */
  filesTruncated: z.boolean(),
  /** When the server read it from the host. */
  readAt: TimestampSchema,
  /** Live summary for a repository PR that is not tracked by the session. */
  detail: PullRequestDetailSchema.optional(),
  /**
   * True when no source control connection serves the repository and the
   * server read it anonymously, as anyone may read a public repository: the
   * view is read-only (no comment, review or merge). Absent otherwise, and
   * from older servers.
   */
  publicRead: z.literal(true).optional(),
});

/** Description and changed files of a session's pull request. */
export type PullRequestDocument = z.infer<typeof PullRequestDocumentSchema>;
