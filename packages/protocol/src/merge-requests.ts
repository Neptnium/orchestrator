import type {
  HostMergeState,
  PullRequestChecksSource,
  PullRequestReviewState,
} from './pull-requests.js';

/*
 * GitLab merge requests, read as the change requests of the protocol (its
 * pull requests). The server's GitLab implementation of the source control
 * provider turns what GitLab says into the shapes its GitHub one already
 * returns (a check run's status and conclusion, a merge state, a review
 * state), with the functions below; from there the pull request contract is
 * the same for both providers (`checkRunState`, `mergeabilityOf`,
 * `reviewStateOf`, `PullRequestDetail`). See docs/protocol.md, "Merge
 * requests on GitLab", and docs/gitlab.md.
 */

/** Progress of a check run, as `checkRunState` reads it. */
export type CheckRunProgress = 'queued' | 'in_progress' | 'completed';

/** Result of a completed check run, as `checkRunState` reads it. */
export type CheckRunConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'skipped'
  | 'timed_out'
  | 'action_required'
  | 'stale'
  | 'unknown';

/** A GitLab job or commit status, read as a check run. */
export interface GitLabCheckRun {
  /** Progress. */
  status: CheckRunProgress;
  /** Result once completed, otherwise null. */
  conclusion: CheckRunConclusion | null;
}

/**
 * Reads a GitLab job (or a commit status an external tool posted) as a
 * check run.
 *
 * @remarks
 * - `success` passes.
 * - `failed` fails, unless the job may fail (`allow_failure`): it is then
 *   `neutral`, which neither fails nor holds the merge request, as on
 *   GitLab.
 * - `canceled` is `cancelled` (a failure); `skipped` is skipped.
 * - `manual`: a job someone must start. One that may fail does not hold the
 *   pipeline (`skipped`); a blocking one does, so it is `queued` until it
 *   runs.
 * - `created`, `pending`, `waiting_for_resource`, `preparing`, `scheduled`
 *   and `waiting_for_callback` are `queued`; `running` and `canceling` are
 *   `in_progress`.
 * - Any other status is completed with `unknown`, which is never a success.
 *
 * @param status - The job's `status` (or the commit status's).
 * @param allowFailure - The job's `allow_failure`.
 * @returns Status and conclusion, for `checkRunState`.
 */
export function gitLabJobCheckRun(status: string, allowFailure: boolean): GitLabCheckRun {
  switch (status) {
    case 'success':
      return { status: 'completed', conclusion: 'success' };
    case 'failed':
      return { status: 'completed', conclusion: allowFailure ? 'neutral' : 'failure' };
    case 'canceled':
      return { status: 'completed', conclusion: 'cancelled' };
    case 'skipped':
      return { status: 'completed', conclusion: 'skipped' };
    case 'manual':
      return allowFailure
        ? { status: 'completed', conclusion: 'skipped' }
        : { status: 'queued', conclusion: null };
    case 'created':
    case 'pending':
    case 'waiting_for_resource':
    case 'preparing':
    case 'scheduled':
    case 'waiting_for_callback':
      return { status: 'queued', conclusion: null };
    case 'running':
    case 'canceling':
      return { status: 'in_progress', conclusion: null };
    default:
      return { status: 'completed', conclusion: 'unknown' };
  }
}

/**
 * Reads the state of a GitLab merge request as a pull request's.
 *
 * @remarks
 * `opened` is `open`, `merged` is `merged`, `closed` is `closed`. `locked`
 * (GitLab holds it while it merges) and any other state are `open`, so the
 * server keeps reading it until GitLab settles.
 *
 * @param state - The merge request's `state`.
 * @returns The state of the pull request contract.
 */
export function gitLabMergeRequestState(state: string): 'open' | 'closed' | 'merged' {
  if (state === 'merged') return 'merged';
  return state === 'closed' ? 'closed' : 'open';
}

/** Whether a GitLab merge request can merge, read as the protocol's mergeability inputs. */
export interface GitLabMergeability {
  /** True when it merges without conflict; null while GitLab computes it. */
  mergeable: boolean | null;
  /** The host merge state (`HostMergeState`), the reason shown on the merge row. */
  state: HostMergeState;
}

/**
 * Reads GitLab's `detailed_merge_status` (and `has_conflicts`) as the merge
 * state of a pull request.
 *
 * @remarks
 * - `unchecked`, `checking`, `preparing` and `approvals_syncing`: not
 *   computed yet (`unknown`, mergeable null), whatever `has_conflicts` says.
 * - `conflict`, or `has_conflicts`: `conflicting`.
 * - `mergeable`: `clean`.
 * - `need_rebase`: `behind`.
 * - `draft_status`: `draft`.
 * - `ci_must_pass`, `ci_still_running`: `unstable` (a pipeline holds it).
 * - `not_open` or no status: `unknown`.
 * - Every other status (`not_approved`, `requested_changes`,
 *   `discussions_not_resolved`, `merge_request_blocked`, a status check, a
 *   security policy, and any status GitLab adds later) is a rule of the
 *   project: `blocked`, without conflict.
 *
 * @param input - `detailedMergeStatus` (null when GitLab gave none) and
 *   `hasConflicts`.
 * @returns Mergeable flag and merge state, for `mergeabilityOf`.
 */
export function gitLabMergeability(input: {
  detailedMergeStatus: string | null;
  hasConflicts: boolean;
}): GitLabMergeability {
  const status = input.detailedMergeStatus;
  if (
    status === 'unchecked' ||
    status === 'checking' ||
    status === 'preparing' ||
    status === 'approvals_syncing'
  ) {
    return { mergeable: null, state: 'unknown' };
  }
  if (status === 'conflict' || input.hasConflicts) {
    return { mergeable: false, state: 'conflicting' };
  }
  switch (status) {
    case 'mergeable':
      return { mergeable: true, state: 'clean' };
    case 'need_rebase':
      return { mergeable: true, state: 'behind' };
    case 'draft_status':
      return { mergeable: true, state: 'draft' };
    case 'ci_must_pass':
    case 'ci_still_running':
      return { mergeable: true, state: 'unstable' };
    case 'not_open':
    case null:
      return { mergeable: null, state: 'unknown' };
    default:
      return { mergeable: true, state: 'blocked' };
  }
}

/**
 * Reads the state of a GitLab reviewer as a review (the reviewers of a merge
 * request: `/projects/:id/merge_requests/:iid/reviewers`).
 *
 * @remarks
 * `approved` approves; `requested_changes` asks for changes; `reviewed`
 * commented; `unapproved` withdrew an approval (`dismissed`);
 * `unreviewed` and `review_started` have not submitted (`pending`). Any
 * other state is null: the reviewer is left out. An approval by someone who
 * is not a reviewer (`approved_by` of the approvals) is an `approved`
 * review too.
 *
 * @param state - The reviewer's `state`.
 * @returns The review state, or null.
 */
export function gitLabReviewState(state: string): PullRequestReviewState | null {
  switch (state) {
    case 'approved':
      return 'approved';
    case 'requested_changes':
      return 'changes_requested';
    case 'reviewed':
      return 'commented';
    case 'unapproved':
      return 'dismissed';
    case 'unreviewed':
    case 'review_started':
      return 'pending';
    default:
      return null;
  }
}

/**
 * First GitLab version whose commit status list filters by pipeline
 * (`pipeline_id` of `GET /projects/:id/repository/commits/:sha/statuses`,
 * "introduced in GitLab 17.9").
 */
export const GITLAB_STATUS_PIPELINE_FILTER_VERSION = { major: 17, minor: 9 } as const;

/**
 * Where the checks of a GitLab merge request are read: always its head
 * pipeline (`head_pipeline.id`, in the project `head_pipeline.project_id`),
 * never every status of a commit. A branch pipeline and a merge request
 * pipeline can run the same commit with the same job names and different
 * results; only the head pipeline is the merge request's.
 *
 * - `pipeline_statuses`: GitLab 17.9 and later,
 *   `GET /projects/:project_id/repository/commits/:sha/statuses?pipeline_id=:id`
 *   (the latest of each name): the pipeline's jobs, trigger jobs and the
 *   statuses other tools posted to it.
 * - `pipeline_jobs`: an older or unknown version,
 *   `GET /projects/:project_id/pipelines/:id/jobs` (retried jobs left out)
 *   and its trigger jobs (`…/bridges`, `…/trigger_jobs` from GitLab 19.2).
 *   Statuses posted by other tools cannot be scoped to the pipeline there,
 *   and are left out.
 */
export type GitLabCheckSource = 'pipeline_statuses' | 'pipeline_jobs';

/**
 * Chooses where the checks of a GitLab merge request are read, from
 * GitLab's version.
 *
 * @param version - GitLab's version (`GET /version`), for example
 *   `17.9.2-ee`; null when unknown.
 * @returns `pipeline_statuses` from 17.9, else `pipeline_jobs`.
 */
export function gitLabCheckSource(version: string | null): GitLabCheckSource {
  const match = version === null ? null : /^(\d+)\.(\d+)/.exec(version);
  if (match === null) return 'pipeline_jobs';
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const { major: needMajor, minor: needMinor } = GITLAB_STATUS_PIPELINE_FILTER_VERSION;
  return major > needMajor || (major === needMajor && minor >= needMinor)
    ? 'pipeline_statuses'
    : 'pipeline_jobs';
}

/** The fields of a GitLab merge request's `head_pipeline` the check lookup needs. */
export interface GitLabHeadPipeline {
  /** Pipeline id. */
  id: number;
  /** Project the pipeline runs in. */
  project_id: number;
  /** Commit the pipeline ran on: a temporary merge commit for a merged-results pipeline. */
  sha: string;
}

/**
 * Builds where the checks of a GitLab merge request are read, from its
 * `head_pipeline` (the provider's `checksSource`).
 *
 * @remarks
 * The pipeline's own commit, not the merge request's `sha`: a merged-results
 * pipeline runs on a temporary merge commit, and reading the source
 * branch's head would show no checks, or a branch pipeline's.
 *
 * @param headPipeline - The merge request's `head_pipeline`, or null when
 *   GitLab gives none (nothing ran, or the user cannot see pipelines).
 * @returns `pipeline` with its project, id and commit, or `none`.
 */
export function gitLabChecksSource(
  headPipeline: GitLabHeadPipeline | null,
): PullRequestChecksSource {
  if (headPipeline === null) return { kind: 'none' };
  return {
    kind: 'pipeline',
    projectId: String(headPipeline.project_id),
    pipelineId: String(headPipeline.id),
    sha: headPipeline.sha,
  };
}
