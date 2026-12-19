import {
  gitLabChecksSource,
  gitLabJobCheckRun,
  gitLabMergeability,
  gitLabMergeRequestState,
  gitLabReviewState,
} from '@app/protocol';
import { z } from 'zod';
import {
  type CheckRun,
  GitHostError,
  type PullRequest,
  type PullRequestCommit,
  type PullRequestDetails,
  type Repository,
  type RepositoryRef,
  type Review,
  type ReviewComment,
} from '../git-host/git-host-provider.js';

/*
 * GitLab's answers, as far as the server reads them, and how they become the
 * host-neutral shapes of `GitHostProvider` (docs/protocol.md, "Merge requests
 * on GitLab"). The decisions about states, checks, mergeability and reviews
 * are the protocol's (`merge-requests.ts`); this module only reads fields.
 * Schemas are lenient about fields the server does not read: GitLab adds
 * fields, and an older version omits some.
 */

/** A GitLab numeric id. */
const IdSchema = z.number().int().nonnegative();

/** A user reference (`author`, `user`). */
const UserRefSchema = z.object({ id: IdSchema, username: z.string() });

/** `GET /user`: the user an OAuth token acts as. */
export const CurrentUserSchema = z.object({
  id: IdSchema,
  username: z.string().min(1),
  name: z.string().nullish(),
  web_url: z.string().nullish(),
  is_admin: z.boolean().nullish(),
  state: z.string().nullish(),
});

/** `GET /users/:id`, as an administrator sees it. */
export const AdminUserSchema = z.object({
  id: IdSchema,
  username: z.string(),
  external: z.boolean().nullish(),
  bot: z.boolean().nullish(),
});

/** `GET /version`. */
export const VersionSchema = z.object({ version: z.string().min(1).max(100) });

/** `GET /projects/:id`. */
export const ProjectSchema = z.object({
  id: IdSchema,
  path: z.string().min(1),
  path_with_namespace: z.string().min(1),
  namespace: z.object({ avatar_url: z.string().nullish() }).nullish().catch(null),
  owner: z.object({ avatar_url: z.string().nullish() }).nullish().catch(null),
  default_branch: z.string().nullish(),
  visibility: z.string().nullish(),
  archived: z.boolean().nullish(),
  http_url_to_repo: z.string().min(1),
  web_url: z.string().min(1),
  /** `merge`, `rebase_merge` or `ff`; present for a member with Developer access or more. */
  merge_method: z.string().nullish(),
  /** `never`, `always`, `default_on` or `default_off`. */
  squash_option: z.string().nullish(),
});

/** `PUT /projects/:id/merge_requests/:iid/merge`: the commits the merge produced. */
export const MergedMergeRequestSchema = z.object({
  merge_commit_sha: z.string().nullish(),
  squash_commit_sha: z.string().nullish(),
});

/** `GET /projects/:id/repository/branches/:branch`. */
export const BranchSchema = z.object({
  name: z.string(),
  commit: z.object({ id: z.string() }),
});

/** A merge request, from a list or read on its own. */
export const MergeRequestSchema = z.object({
  id: IdSchema,
  iid: z.number().int().positive(),
  project_id: IdSchema,
  title: z.string(),
  description: z.string().nullish(),
  state: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  merged_at: z.string().nullish(),
  closed_at: z.string().nullish(),
  target_branch: z.string(),
  source_branch: z.string(),
  source_project_id: IdSchema.nullish(),
  author: UserRefSchema.nullish(),
  draft: z.boolean().nullish(),
  work_in_progress: z.boolean().nullish(),
  sha: z.string().nullish(),
  web_url: z.string(),
  detailed_merge_status: z.string().nullish(),
  has_conflicts: z.boolean().nullish(),
  changes_count: z.string().nullish(),
  diff_refs: z
    .object({
      base_sha: z.string().nullish(),
      head_sha: z.string().nullish(),
      start_sha: z.string().nullish(),
    })
    .nullish(),
  head_pipeline: z.object({ id: IdSchema, project_id: IdSchema, sha: z.string() }).nullish(),
});

/** A merge request as GitLab answers it. */
export type GitLabMergeRequest = z.output<typeof MergeRequestSchema>;

/** A commit of a merge request. */
export const CommitSchema = z.object({
  id: z.string(),
  message: z.string().nullish(),
  title: z.string().nullish(),
  author_name: z.string().nullish(),
  authored_date: z.string().nullish(),
  web_url: z.string().nullish(),
});

/** A job (or a trigger job) of a pipeline. */
export const JobSchema = z.object({
  id: IdSchema,
  name: z.string(),
  status: z.string(),
  allow_failure: z.boolean().nullish(),
  web_url: z.string().nullish(),
  started_at: z.string().nullish(),
  finished_at: z.string().nullish(),
});

/** A commit status (a job, a trigger job, or a status another tool posted). */
export const CommitStatusSchema = z.object({
  id: IdSchema,
  name: z.string(),
  status: z.string(),
  allow_failure: z.boolean().nullish(),
  target_url: z.string().nullish(),
  description: z.string().nullish(),
  started_at: z.string().nullish(),
  finished_at: z.string().nullish(),
  pipeline_id: IdSchema.nullish(),
});

/** A reviewer of a merge request. */
export const ReviewerSchema = z.object({
  user: UserRefSchema,
  state: z.string(),
  created_at: z.string().nullish(),
});

/** `GET /projects/:id/merge_requests/:iid/approvals`. */
export const ApprovalsSchema = z.object({
  approved_by: z
    .array(z.object({ user: UserRefSchema, approved_at: z.string().nullish() }))
    .nullish(),
});

/** A note of a discussion. */
const NoteSchema = z.object({
  id: IdSchema,
  type: z.string().nullish(),
  body: z.string(),
  author: UserRefSchema.nullish(),
  created_at: z.string(),
  updated_at: z.string().nullish(),
  system: z.boolean().nullish(),
  resolvable: z.boolean().nullish(),
  resolved: z.boolean().nullish(),
  position: z
    .object({
      head_sha: z.string().nullish(),
      new_path: z.string().nullish(),
      old_path: z.string().nullish(),
      new_line: z.number().int().nullish(),
      old_line: z.number().int().nullish(),
    })
    .nullish(),
});

/** A discussion of a merge request. */
export const DiscussionSchema = z.object({
  id: z.string(),
  notes: z.array(NoteSchema),
});

/** `POST /projects/:id/deploy_tokens`. */
export const DeployTokenSchema = z.object({
  id: IdSchema,
  username: z.string().min(1),
  token: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
});

/** `GET /projects/:id/deploy_tokens/:token_id`. */
export const DeployTokenStateSchema = z.object({
  id: IdSchema,
  revoked: z.boolean().nullish(),
  expired: z.boolean().nullish(),
});

/** `POST /projects/:id/access_tokens` and `…/rotate`. */
export const ProjectAccessTokenSchema = z.object({
  id: IdSchema,
  user_id: IdSchema,
  token: z.string().min(1),
});

/** `GET /projects/:id/access_tokens/:token_id`. */
export const ProjectAccessTokenStateSchema = z.object({
  id: IdSchema,
  revoked: z.boolean().nullish(),
  active: z.boolean().nullish(),
});

/**
 * Validates one of GitLab's answers.
 *
 * @param schema - What the answer must look like.
 * @param body - The parsed answer.
 * @param what - What the answer is, for the error.
 * @returns The validated answer.
 * @throws GitHostError `server` naming the fields at fault, never their values.
 */
export function parseGitLab<S extends z.ZodType>(
  schema: S,
  body: unknown,
  what: string,
): z.output<S> {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'))];
  throw new GitHostError(
    'server',
    `GitLab answered an unexpected ${what} (fields: ${fields.slice(0, 5).join(', ')})`,
  );
}

/**
 * Splits a project's full path into the owner (its namespaces) and its name.
 *
 * @param pathWithNamespace - `group/subgroup/project`.
 * @returns `{ owner: 'group/subgroup', name: 'project' }`.
 */
export function repositoryRefOf(pathWithNamespace: string): RepositoryRef {
  const slash = pathWithNamespace.lastIndexOf('/');
  return { owner: pathWithNamespace.slice(0, slash), name: pathWithNamespace.slice(slash + 1) };
}

/**
 * Maps a project.
 *
 * @param raw - GitLab project.
 * @returns The host-neutral repository.
 */
export function toRepository(raw: z.output<typeof ProjectSchema>): Repository {
  const ref = repositoryRefOf(raw.path_with_namespace);
  const ownerAvatarUrl = raw.namespace?.avatar_url ?? raw.owner?.avatar_url;
  return {
    id: String(raw.id),
    owner: ref.owner,
    ...(ownerAvatarUrl ? { ownerAvatarUrl } : {}),
    name: ref.name,
    private: raw.visibility !== 'public',
    archived: raw.archived === true,
    defaultBranch: raw.default_branch ?? 'main',
    cloneUrl: raw.http_url_to_repo,
    url: raw.web_url,
  };
}

/**
 * Maps a merge request as listed.
 *
 * @param raw - GitLab merge request.
 * @param repository - The project it belongs to.
 * @returns The host-neutral pull request. `head.repository` is the project
 *   for a merge request of its own branches, null for one from a fork (the
 *   server never follows those). `base.sha` is GitLab's `diff_refs`
 *   commit, empty when the answer has none.
 */
export function toPullRequest(raw: GitLabMergeRequest, repository: RepositoryRef): PullRequest {
  const state = gitLabMergeRequestState(raw.state);
  const sameProject = (raw.source_project_id ?? raw.project_id) === raw.project_id;
  return {
    id: String(raw.id),
    number: raw.iid,
    url: raw.web_url,
    title: raw.title,
    body:
      raw.description === null || raw.description === undefined || raw.description === ''
        ? null
        : raw.description,
    state,
    draft: raw.draft ?? raw.work_in_progress ?? false,
    author: raw.author?.username ?? null,
    head: {
      ref: raw.source_branch,
      sha: raw.sha ?? '',
      repository: sameProject ? repository : null,
    },
    base: {
      ref: raw.target_branch,
      sha: raw.diff_refs?.start_sha ?? raw.diff_refs?.base_sha ?? '',
      repository,
    },
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    closedAt: raw.closed_at ?? (state === 'merged' ? (raw.merged_at ?? null) : null),
    mergedAt: raw.merged_at ?? null,
  };
}

/**
 * Maps a merge request read on its own.
 *
 * @param raw - GitLab merge request.
 * @param repository - The project it belongs to.
 * @returns The pull request with its mergeability (`gitLabMergeability`),
 *   its changed files (null for `1000+`) and where its checks are read (its
 *   head pipeline, `gitLabChecksSource`). GitLab counts neither lines nor
 *   commits here.
 */
export function toPullRequestDetails(
  raw: GitLabMergeRequest,
  repository: RepositoryRef,
): PullRequestDetails {
  const changes = raw.changes_count ?? null;
  const changedFiles = changes !== null && /^\d+$/.test(changes) ? Number(changes) : null;
  return {
    ...toPullRequest(raw, repository),
    mergeability: gitLabMergeability({
      detailedMergeStatus: raw.detailed_merge_status ?? null,
      hasConflicts: raw.has_conflicts === true,
    }),
    commitCount: null,
    additions: null,
    deletions: null,
    changedFiles,
    checksSource: gitLabChecksSource(raw.head_pipeline ?? null),
  };
}

/**
 * Maps a commit of a merge request.
 *
 * @param raw - GitLab commit.
 * @returns The host-neutral commit; GitLab names no account for its author.
 */
export function toPullRequestCommit(raw: z.output<typeof CommitSchema>): PullRequestCommit {
  return {
    sha: raw.id,
    message: raw.message ?? raw.title ?? '',
    authorName: raw.author_name ?? null,
    authorLogin: null,
    authoredAt: raw.authored_date ?? null,
    url: raw.web_url ?? '',
  };
}

/**
 * Maps a job or a commit status to a check run (`gitLabJobCheckRun`).
 *
 * @param raw - The job or status.
 * @param sha - The commit its pipeline ran on.
 * @returns The check run.
 */
export function toCheckRun(
  raw: {
    id: number;
    name: string;
    status: string;
    allow_failure?: boolean | null;
    started_at?: string | null;
    finished_at?: string | null;
    web_url?: string | null;
    target_url?: string | null;
    description?: string | null;
  },
  sha: string,
): CheckRun {
  const { status, conclusion } = gitLabJobCheckRun(raw.status, raw.allow_failure === true);
  return {
    id: String(raw.id),
    name: raw.name,
    headSha: sha,
    status,
    conclusion,
    app: 'gitlab',
    url: raw.web_url ?? raw.target_url ?? null,
    title: raw.description === undefined || raw.description === '' ? null : raw.description,
    summary: null,
    startedAt: raw.started_at ?? null,
    completedAt: status === 'completed' ? (raw.finished_at ?? null) : null,
  };
}

/**
 * Builds the reviews of a merge request from its reviewers and approvals.
 *
 * @remarks
 * One review per reviewer whose state means something (`gitLabReviewState`),
 * and an `approved` review for each approver who is not a reviewer. GitLab
 * keeps no review text and names no commit. `submittedAt` is the approval's
 * `approved_at` when GitLab gives one; null otherwise (the sync then keeps
 * when it first saw the review).
 *
 * @param reviewers - The reviewers.
 * @param approvals - The approvals.
 * @param url - The merge request's page.
 * @returns The reviews, oldest first (those without a time last).
 */
export function toReviews(
  reviewers: readonly z.output<typeof ReviewerSchema>[],
  approvals: z.output<typeof ApprovalsSchema>,
  url: string,
): Review[] {
  const approvedAt = new Map<number, string | null>();
  for (const approval of approvals.approved_by ?? []) {
    approvedAt.set(approval.user.id, approval.approved_at ?? null);
  }
  const reviews: Review[] = [];
  const reviewerIds = new Set<number>();
  for (const reviewer of reviewers) {
    reviewerIds.add(reviewer.user.id);
    let state = gitLabReviewState(reviewer.state);
    // An approval the reviewer list does not show yet (an older GitLab).
    if (state !== 'approved' && approvedAt.has(reviewer.user.id)) state = 'approved';
    if (state === null) continue;
    reviews.push({
      id: `reviewer:${reviewer.user.id}`,
      author: reviewer.user.username,
      state,
      body: '',
      commitSha: null,
      submittedAt: state === 'approved' ? (approvedAt.get(reviewer.user.id) ?? null) : null,
      url,
    });
  }
  for (const approval of approvals.approved_by ?? []) {
    if (reviewerIds.has(approval.user.id)) continue;
    reviews.push({
      id: `approval:${approval.user.id}`,
      author: approval.user.username,
      state: 'approved',
      body: '',
      commitSha: null,
      submittedAt: approval.approved_at ?? null,
      url,
    });
  }
  return reviews.sort(
    (a, b) =>
      (a.submittedAt === null ? 1 : 0) - (b.submittedAt === null ? 1 : 0) ||
      (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''),
  );
}

/**
 * Builds the review comments of a merge request from its discussions: the
 * diff notes of the threads that are not resolved, oldest first.
 *
 * @param discussions - The discussions.
 * @param url - The merge request's page, for each note's link.
 * @returns The review comments.
 */
export function toReviewComments(
  discussions: readonly z.output<typeof DiscussionSchema>[],
  url: string,
): ReviewComment[] {
  const comments: ReviewComment[] = [];
  for (const discussion of discussions) {
    const notes = discussion.notes.filter((note) => note.system !== true);
    const resolvable = notes.filter((note) => note.resolvable === true);
    // A thread whose every resolvable note is resolved is resolved.
    if (resolvable.length > 0 && resolvable.every((note) => note.resolved === true)) continue;
    const first = notes[0];
    for (const note of notes) {
      if (note.type !== 'DiffNote' || note.position === null || note.position === undefined)
        continue;
      const position = note.position;
      const line = position.new_line ?? position.old_line ?? null;
      comments.push({
        id: String(note.id),
        reviewId: null,
        inReplyToId: first === undefined || first.id === note.id ? null : String(first.id),
        author: note.author?.username ?? null,
        body: note.body,
        path: position.new_path ?? position.old_path ?? '',
        line,
        side:
          position.new_line !== null && position.new_line !== undefined
            ? 'right'
            : position.old_line !== null && position.old_line !== undefined
              ? 'left'
              : null,
        commitSha: position.head_sha ?? '',
        diffHunk: null,
        createdAt: note.created_at,
        updatedAt: note.updated_at ?? note.created_at,
        url: `${url}#note_${note.id}`,
      });
    }
  }
  return comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
