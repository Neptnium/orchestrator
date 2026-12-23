import { GitShaSchema } from '@app/protocol';
import { z } from 'zod';
import { renderedMarkdownOf } from './github-rendered-markdown.js';
import {
  type CheckRun,
  type CombinedStatus,
  type CommitStatus,
  GitHostError,
  type Mergeability,
  type PullRequest,
  type PullRequestBranch,
  type PullRequestCommit,
  type PullRequestDetails,
  type Repository,
  type Review,
  type ReviewComment,
} from '../git-host/git-host-provider.js';

/*
 * Shapes of the GitHub REST answers the client reads, and their mapping to
 * the host-neutral types. Only the fields that are used are declared (zod
 * drops the rest). Fields GitHub Enterprise Server versions may omit are
 * optional; enumerations are read as plain strings and mapped, so a value
 * GitHub adds later degrades to a neutral one instead of failing the call.
 */

/** An account reference; null or absent for a deleted account. */
const AccountSchema = z.object({ login: z.string() }).nullish();

const text = z.string().nullish();

/** `GET /repos/{owner}/{repo}/installation`. */
export const InstallationSchema = z.object({
  id: z.number().int().positive(),
  /** What the account granted the App on this installation; absent on a host that omits it. */
  permissions: z.record(z.string(), z.string()).optional(),
});

/** `POST /app/installations/{id}/access_tokens`. */
export const AccessTokenSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string(),
  permissions: z.record(z.string(), z.string()).optional(),
  repositories: z
    .array(z.object({ id: z.number(), name: z.string(), full_name: z.string().optional() }))
    .optional(),
});

/** `GET /repos/{owner}/{repo}/git/ref/{ref}`: one reference and the object it points at. */
export const GitRefSchema = z.object({
  ref: z.string(),
  object: z.object({ sha: z.string() }),
});

/** The identity of a repository: `GET /repos/{owner}/{repo}`, reduced to its id. */
export const RepositoryIdSchema = z.object({ id: z.number() });

/** `GET /repos/{owner}/{repo}`. */
export const RepositorySchema = z.object({
  id: z.number(),
  name: z.string(),
  owner: z.object({ login: z.string(), avatar_url: z.string().nullish().catch(null) }),
  private: z.boolean(),
  archived: z.boolean().optional(),
  default_branch: z.string(),
  clone_url: z.string(),
  html_url: z.string(),
});

const BranchSchema = z.object({
  ref: z.string(),
  sha: z.string(),
  repo: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }).nullish(),
});

/** An item of `GET /repos/{owner}/{repo}/pulls`. */
export const PullRequestSchema = z.object({
  id: z.number(),
  number: z.number().int(),
  html_url: z.string(),
  title: z.string(),
  body: text,
  /** GitHub's rendering of `body`, with the `full+json` media type only. */
  body_html: text,
  state: z.string(),
  draft: z.boolean().optional(),
  user: AccountSchema,
  head: BranchSchema,
  base: BranchSchema,
  created_at: z.string(),
  updated_at: z.string(),
  closed_at: text,
  merged_at: text,
});

/** `GET /repos/{owner}/{repo}/pulls/{number}` and the answer of a creation. */
export const PullRequestDetailsSchema = PullRequestSchema.extend({
  mergeable: z.boolean().nullish(),
  mergeable_state: z.string().optional(),
  commits: z.number().optional(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  changed_files: z.number().optional(),
});

/** An item of `GET /repos/{owner}/{repo}/pulls/{number}/commits`. */
export const CommitSchema = z.object({
  sha: z.string(),
  html_url: z.string(),
  commit: z.object({
    message: z.string(),
    author: z.object({ name: z.string().optional(), date: z.string().optional() }).nullish(),
  }),
  author: AccountSchema,
});

/** A page of `GET /repos/{owner}/{repo}/commits/{ref}/check-runs`. */
export const CheckRunsPageSchema = z.object({
  check_runs: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: text,
      html_url: text,
      started_at: text,
      completed_at: text,
      app: z.object({ slug: z.string().optional() }).nullish(),
      output: z.object({ title: text, summary: text }).nullish(),
    }),
  ),
});

/** A page of `GET /repos/{owner}/{repo}/commits/{ref}/status`. */
export const CombinedStatusSchema = z.object({
  state: z.string(),
  sha: z.string(),
  statuses: z.array(
    z.object({
      context: z.string(),
      state: z.string(),
      description: text,
      target_url: text,
      updated_at: z.string(),
    }),
  ),
});

/** An item of `GET /repos/{owner}/{repo}/pulls/{number}/reviews`. */
export const ReviewSchema = z.object({
  id: z.number(),
  user: AccountSchema,
  body: text,
  state: z.string(),
  commit_id: text,
  submitted_at: text,
  html_url: text,
});

/** An item of `GET /repos/{owner}/{repo}/pulls/{number}/comments`. */
export const ReviewCommentSchema = z.object({
  id: z.number(),
  pull_request_review_id: z.number().nullish(),
  in_reply_to_id: z.number().nullish(),
  user: AccountSchema,
  body: z.string(),
  path: z.string(),
  line: z.number().nullish(),
  side: text,
  commit_id: z.string(),
  diff_hunk: text,
  created_at: z.string(),
  updated_at: z.string(),
  html_url: z.string(),
});

/**
 * Validates a GitHub answer against its schema.
 *
 * @param schema - Expected shape.
 * @param body - Parsed JSON body.
 * @param what - What was being read, for the error.
 * @returns The typed value, limited to the declared fields.
 * @throws GitHostError `server` when the answer does not match. The message
 *   names the offending fields, never their values.
 */
export function parseGitHub<S extends z.ZodType>(
  schema: S,
  body: unknown,
  what: string,
): z.output<S> {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'))];
  throw new GitHostError(
    'server',
    `GitHub answered an unexpected ${what} (fields: ${fields.slice(0, 5).join(', ')})`,
  );
}

/**
 * Maps a repository.
 *
 * @param raw - GitHub repository.
 * @returns The host-neutral repository.
 */
export function toRepository(raw: z.output<typeof RepositorySchema>): Repository {
  return {
    id: String(raw.id),
    owner: raw.owner.login,
    ...(raw.owner.avatar_url ? { ownerAvatarUrl: raw.owner.avatar_url } : {}),
    name: raw.name,
    private: raw.private,
    archived: raw.archived ?? false,
    defaultBranch: raw.default_branch,
    cloneUrl: raw.clone_url,
    url: raw.html_url,
  };
}

function toBranch(raw: z.output<typeof BranchSchema>): PullRequestBranch {
  return {
    ref: raw.ref,
    sha: raw.sha,
    repository:
      raw.repo === null || raw.repo === undefined
        ? null
        : { owner: raw.repo.owner.login, name: raw.repo.name },
  };
}

/**
 * Maps a pull request from a listing.
 *
 * @param raw - GitHub pull request.
 * @returns The host-neutral pull request.
 */
export function toPullRequest(raw: z.output<typeof PullRequestSchema>): PullRequest {
  const mergedAt = raw.merged_at ?? null;
  return {
    id: String(raw.id),
    number: raw.number,
    url: raw.html_url,
    title: raw.title,
    body: raw.body === undefined || raw.body === '' ? null : raw.body,
    state: mergedAt !== null ? 'merged' : raw.state === 'open' ? 'open' : 'closed',
    draft: raw.draft ?? false,
    author: raw.user?.login ?? null,
    head: toBranch(raw.head),
    base: toBranch(raw.base),
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    closedAt: raw.closed_at ?? null,
    mergedAt,
  };
}

/** GitHub's `mergeable_state` values and what they mean here. */
const MERGE_STATES: Readonly<Record<string, Mergeability['state']>> = {
  clean: 'clean',
  // Mergeable with passing checks; pre-receive hooks will still run.
  has_hooks: 'clean',
  unstable: 'unstable',
  blocked: 'blocked',
  behind: 'behind',
  dirty: 'conflicting',
  draft: 'draft',
};

// Origin of a web address; empty when it is not one (no reference is kept then).
function originOf(address: string): string {
  return URL.parse(address)?.origin ?? '';
}

/**
 * Maps a pull request read on its own.
 *
 * @param raw - GitHub pull request.
 * @returns The host-neutral pull request with its mergeability.
 */
export function toPullRequestDetails(
  raw: z.output<typeof PullRequestDetailsSchema>,
): PullRequestDetails {
  const rendered = renderedMarkdownOf(raw.body_html, raw.body ?? '', originOf(raw.html_url));
  return {
    ...toPullRequest(raw),
    ...(rendered === undefined ? {} : { rendered }),
    mergeability: {
      mergeable: raw.mergeable ?? null,
      state: MERGE_STATES[raw.mergeable_state ?? ''] ?? 'unknown',
    },
    commitCount: raw.commits ?? null,
    additions: raw.additions ?? null,
    deletions: raw.deletions ?? null,
    changedFiles: raw.changed_files ?? null,
    // GitHub's checks belong to the head commit (docs/protocol.md, "The server side").
    checksSource: GitShaSchema.safeParse(raw.head.sha).success
      ? { kind: 'commit', sha: raw.head.sha }
      : { kind: 'none' },
  };
}

/**
 * Maps a commit of a pull request.
 *
 * @param raw - GitHub commit.
 * @returns The host-neutral commit.
 */
export function toPullRequestCommit(raw: z.output<typeof CommitSchema>): PullRequestCommit {
  return {
    sha: raw.sha,
    message: raw.commit.message,
    authorName: raw.commit.author?.name ?? null,
    authorLogin: raw.author?.login ?? null,
    authoredAt: raw.commit.author?.date ?? null,
    url: raw.html_url,
  };
}

const CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
]);

/**
 * Maps the check runs of a page.
 *
 * @remarks
 * GitHub has more "not started" statuses than `queued` (`waiting`,
 * `requested`, `pending`); they all mean the same to a reader. A conclusion
 * this server does not know becomes `unknown`, which is never a success.
 *
 * @param page - A page of check runs.
 * @returns The host-neutral check runs.
 */
export function toCheckRuns(page: z.output<typeof CheckRunsPageSchema>): CheckRun[] {
  return page.check_runs.map((raw) => {
    const status =
      raw.status === 'completed'
        ? 'completed'
        : raw.status === 'in_progress'
          ? 'in_progress'
          : 'queued';
    const conclusion = raw.conclusion ?? null;
    return {
      id: String(raw.id),
      name: raw.name,
      headSha: raw.head_sha,
      status,
      conclusion:
        conclusion === null
          ? null
          : CHECK_CONCLUSIONS.has(conclusion)
            ? (conclusion as CheckRun['conclusion'])
            : 'unknown',
      app: raw.app?.slug ?? null,
      url: raw.html_url ?? null,
      title: raw.output?.title ?? null,
      summary: raw.output?.summary ?? null,
      startedAt: raw.started_at ?? null,
      completedAt: raw.completed_at ?? null,
    };
  });
}

function toStatusState(state: string): CommitStatus['state'] {
  // A state this server does not know is not a success.
  return state === 'success' || state === 'failure' || state === 'error' ? state : 'pending';
}

/**
 * Maps a combined status read over one or more pages.
 *
 * @param pages - Every page of the answer; the first one carries the state.
 * @returns The host-neutral combined status.
 * @throws GitHostError `server` when there is no page.
 */
export function toCombinedStatus(pages: z.output<typeof CombinedStatusSchema>[]): CombinedStatus {
  const first = pages[0];
  if (first === undefined) throw new GitHostError('server', 'GitHub answered no combined status');
  const combined = toStatusState(first.state);
  return {
    sha: first.sha,
    state: combined === 'error' ? 'failure' : combined,
    statuses: pages.flatMap((page) =>
      page.statuses.map((raw) => ({
        context: raw.context,
        state: toStatusState(raw.state),
        description: raw.description ?? null,
        targetUrl: raw.target_url ?? null,
        updatedAt: raw.updated_at,
      })),
    ),
  };
}

const REVIEW_STATES: Readonly<Record<string, Review['state']>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
  PENDING: 'pending',
};

/**
 * Maps a review.
 *
 * @param raw - GitHub review.
 * @returns The host-neutral review. A state this server does not know reads
 *   as `commented`, which neither approves nor blocks.
 */
export function toReview(raw: z.output<typeof ReviewSchema>): Review {
  return {
    id: String(raw.id),
    author: raw.user?.login ?? null,
    state: REVIEW_STATES[raw.state.toUpperCase()] ?? 'commented',
    body: raw.body ?? '',
    commitSha: raw.commit_id ?? null,
    submittedAt: raw.submitted_at ?? null,
    url: raw.html_url ?? null,
  };
}

function idOrNull(id: number | null | undefined): string | null {
  return id === null || id === undefined ? null : String(id);
}

/**
 * Maps a review comment.
 *
 * @param raw - GitHub review comment.
 * @returns The host-neutral review comment.
 */
export function toReviewComment(raw: z.output<typeof ReviewCommentSchema>): ReviewComment {
  const side = raw.side?.toUpperCase();
  return {
    id: String(raw.id),
    reviewId: idOrNull(raw.pull_request_review_id),
    inReplyToId: idOrNull(raw.in_reply_to_id),
    author: raw.user?.login ?? null,
    body: raw.body,
    path: raw.path,
    line: raw.line ?? null,
    side: side === 'LEFT' ? 'left' : side === 'RIGHT' ? 'right' : null,
    commitSha: raw.commit_id,
    diffHunk: raw.diff_hunk ?? null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    url: raw.html_url,
  };
}
