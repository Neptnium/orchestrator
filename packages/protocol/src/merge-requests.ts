import { z } from 'zod';
import { hasDefinedField, IdSchema, TimestampSchema } from './common.js';
import { GitShaSchema } from './git.js';
import { ApprovalsSourceSchema, ApprovalsToMergeSchema } from './organization-policies.js';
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

/*
 * Merging a session's pull request from the product: the merge itself
 * (people with write access), merge requests (people with read access, and
 * the agent when the project asks for a human), and the project's "Agent
 * merges" setting. See docs/protocol.md, "Merging a pull request".
 */

/**
 * How a pull request is merged.
 *
 * @remarks
 * - `squash`: one commit on the base branch.
 * - `merge`: a merge commit keeps every commit.
 * - `rebase`: the commits are replayed on the base branch, no merge commit.
 *
 * A repository allows some of them only (GitHub's `allow_*_merge`, GitLab's
 * merge method and squash option).
 */
export const MERGE_METHODS = ['squash', 'merge', 'rebase'] as const;

/** Schema of a merge method, see {@link MERGE_METHODS}. */
export const MergeMethodSchema = z.enum(MERGE_METHODS);

/** A merge method, see {@link MERGE_METHODS}. */
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

/** Label of each merge method, as the merge button and its menu show them. */
export const MERGE_METHOD_LABELS: Readonly<Record<MergeMethod, string>> = {
  squash: 'Squash and merge',
  merge: 'Create a merge commit',
  rebase: 'Rebase and merge',
};

/**
 * What the agent's merge command does, the project setting "Agent merges".
 *
 * @remarks
 * - `off`: the agent cannot merge; its instructions do not mention the command.
 * - `ask`: the agent's merge becomes a pending merge request a person approves.
 * - `auto`: the server merges when the pull request can merge (and, with
 *   `requireApprovedReview`, a review approved its head).
 */
export const AGENT_MERGE_MODES = ['off', 'ask', 'auto'] as const;

/** Schema of an agent merge mode, see {@link AGENT_MERGE_MODES}. */
export const AgentMergeModeSchema = z.enum(AGENT_MERGE_MODES);

/** An agent merge mode, see {@link AGENT_MERGE_MODES}. */
export type AgentMergeMode = z.infer<typeof AgentMergeModeSchema>;

/**
 * Schema of a project's merge settings, `settings.merges` of a project.
 *
 * @remarks
 * Every field has a default, so a project that never saved them parses:
 * - `agentMerges`: see {@link AGENT_MERGE_MODES}; `off` by default;
 * - `requireApprovedReview`: in `auto`, the server also waits for a review
 *   that approved the current head; on by default;
 * - `defaultMethod`: the method of the merge button and of the agent's merge
 *   when it names none; `squash` by default.
 * - `approvalsToMerge`: the project layer of the "approvals to merge" policy
 *   (`effectiveApprovalsToMerge`): it can ask for more than the instance,
 *   organization and teams, never fewer; 0 by default.
 */
export const ProjectMergeSettingsSchema = z.object({
  agentMerges: AgentMergeModeSchema.default('off'),
  requireApprovedReview: z.boolean().default(true),
  defaultMethod: MergeMethodSchema.default('squash'),
  approvalsToMerge: ApprovalsToMergeSchema.default(0),
});

/** A project's merge settings, see {@link ProjectMergeSettingsSchema}. */
export type ProjectMergeSettings = z.infer<typeof ProjectMergeSettingsSchema>;

/** Merge settings of a project that never saved any. */
export const DEFAULT_PROJECT_MERGE_SETTINGS: Readonly<ProjectMergeSettings> = {
  agentMerges: 'off',
  requireApprovedReview: true,
  defaultMethod: 'squash',
  approvalsToMerge: 0,
};

/** Schema of a change to a project's merge settings: the fields it names. */
export const ProjectMergeSettingsPatchSchema = z
  .strictObject({
    agentMerges: AgentMergeModeSchema.optional(),
    requireApprovedReview: z.boolean().optional(),
    defaultMethod: MergeMethodSchema.optional(),
    approvalsToMerge: ApprovalsToMergeSchema.optional(),
  })
  .refine(hasDefinedField, 'Nothing to change');

/** A change to a project's merge settings, see {@link ProjectMergeSettingsPatchSchema}. */
export type ProjectMergeSettingsPatch = z.infer<typeof ProjectMergeSettingsPatchSchema>;

/**
 * Why a merge, a merge request or its approval was refused.
 *
 * @remarks
 * - `forbidden`: the caller may not merge (read-only access: request a merge
 *   instead), or may not decide this request.
 * - `no_pull_request`: the session has no pull request.
 * - `not_configured`: no source control connection serves the repository,
 *   or it cannot merge.
 * - `not_mergeable`: closed, merged, draft, conflicting, behind its base,
 *   blocked by a rule of the repository, or the host still computes it.
 * - `checks_not_passed`: a check failed or still runs.
 * - `review_required`: the project requires an approved review before the
 *   agent merges, and none approved the head.
 * - `head_moved`: the head commit is not the one the caller saw.
 * - `pull_request_changed`: the session now follows another pull request
 *   than the one the caller saw (or the request was made for).
 * - `method_not_allowed`: the repository does not allow this merge method.
 * - `host_forbidden`: the git host refused the server's identity the
 *   permission (see docs/github.md, "Merging").
 * - `agent_merges_off`: the project does not let the agent merge.
 * - `approvals_missing`: fewer distinct approvals of the current head than the
 *   policy's "approvals to merge".
 * - `request_closed`: the merge request was already decided or expired.
 * - `merge_in_progress`: a merge of this pull request (or by this agent
 *   command) is running; ask again in a moment.
 * - `host_unavailable`: the git host did not answer.
 */
export const MERGE_ERROR_CODES = [
  'forbidden',
  'no_pull_request',
  'not_configured',
  'not_mergeable',
  'checks_not_passed',
  'review_required',
  'head_moved',
  'pull_request_changed',
  'method_not_allowed',
  'host_forbidden',
  'agent_merges_off',
  'approvals_missing',
  'request_closed',
  'merge_in_progress',
  'host_unavailable',
] as const;

/** Schema of a merge error code, see {@link MERGE_ERROR_CODES}. */
export const MergeErrorCodeSchema = z.enum(MERGE_ERROR_CODES);

/** A merge error code, see {@link MERGE_ERROR_CODES}. */
export type MergeErrorCode = z.infer<typeof MergeErrorCodeSchema>;

/** HTTP status of each merge error code. */
export const MERGE_ERROR_HTTP_STATUS: Readonly<Record<MergeErrorCode, number>> = {
  forbidden: 403,
  no_pull_request: 404,
  not_configured: 501,
  not_mergeable: 409,
  checks_not_passed: 409,
  review_required: 409,
  head_moved: 409,
  pull_request_changed: 409,
  method_not_allowed: 422,
  host_forbidden: 403,
  agent_merges_off: 403,
  approvals_missing: 409,
  request_closed: 409,
  merge_in_progress: 409,
  host_unavailable: 502,
};

/** Schema of the error body of the merge routes. */
export const MergeApiErrorSchema = z.object({
  statusCode: z.int(),
  error: z.string(),
  message: z.string(),
  code: MergeErrorCodeSchema,
});

/** Error body of the merge routes, see {@link MergeApiErrorSchema}. */
export type MergeApiError = z.infer<typeof MergeApiErrorSchema>;

/**
 * Schema of `POST /api/sessions/:id/pull-request/merge`: the method, and the
 * pull request and head commit the person saw. The server merges only that
 * pull request at that commit.
 */
export const MergePullRequestRequestSchema = z.strictObject({
  method: MergeMethodSchema,
  expectedHeadSha: GitShaSchema,
  pullRequestNumber: z.int().min(1),
});

/** Body of a merge, see {@link MergePullRequestRequestSchema}. */
export type MergePullRequestRequest = z.infer<typeof MergePullRequestRequestSchema>;

/** Schema of the answer to a merge: the merge commit, when the host names it. */
export const MergeResultSchema = z.object({
  merged: z.literal(true),
  sha: GitShaSchema.nullable(),
});

/** Answer to a merge, see {@link MergeResultSchema}. */
export type MergeResult = z.infer<typeof MergeResultSchema>;

/**
 * Schema of the approvals a merge needs and has.
 *
 * @remarks
 * `required`: the largest "approvals to merge" of the layers (`sources`).
 * `current`: the distinct approvals of the current head, as the merge gate
 * counts them; null when the git host could not be read. `unproven`:
 * approvals that name no commit (GitLab), which never count.
 * `changesRequested`: a deciding review asks for changes.
 */
export const MergeApprovalsSchema = z.object({
  required: ApprovalsToMergeSchema,
  current: z.int().min(0).nullable(),
  /** The head `current` counts approvals of; null when nothing was counted. */
  headSha: GitShaSchema.nullable().default(null),
  unproven: z.int().min(0),
  /**
   * The author of the head commit is unknown (GitLab, no linked account, a
   * failed read): no approval on the git host counts, built-in ones do.
   */
  authorUnknown: z.boolean().default(false),
  changesRequested: z.boolean(),
  sources: z.array(ApprovalsSourceSchema).max(300),
});

/** The approvals a merge needs and has, see {@link MergeApprovalsSchema}. */
export type MergeApprovals = z.infer<typeof MergeApprovalsSchema>;

/**
 * Schema of `GET /api/sessions/:id/pull-request/merge`: what the merge
 * control offers the caller.
 *
 * @remarks
 * `methods` is what the repository allows, in {@link MERGE_METHODS} order;
 * null when the host could not tell (the control then offers the project's
 * default only). `canMerge`: the caller has write access; otherwise the
 * control offers "Request merge". `approvals`: what the "approvals to merge"
 * policy needs, and what the current head has (see {@link MergeApprovalsSchema}).
 */
export const MergeOptionsSchema = z.object({
  canMerge: z.boolean(),
  methods: z.array(MergeMethodSchema).max(MERGE_METHODS.length).nullable(),
  defaultMethod: MergeMethodSchema,
  approvals: MergeApprovalsSchema.optional(),
});

/** What the merge control offers, see {@link MergeOptionsSchema}. */
export type MergeOptions = z.infer<typeof MergeOptionsSchema>;

/**
 * State of a merge request.
 *
 * @remarks
 * `pending` until a person decides; `merged` once approved and merged;
 * `declined` with the decider's reason; `expired` when the head moved or the
 * pull request closed first; `failed` when the approval's merge failed (the
 * message says why).
 */
export const MERGE_REQUEST_STATES = ['pending', 'merged', 'declined', 'expired', 'failed'] as const;

/** Schema of a merge request state, see {@link MERGE_REQUEST_STATES}. */
export const MergeRequestStateSchema = z.enum(MERGE_REQUEST_STATES);

/** A merge request state, see {@link MERGE_REQUEST_STATES}. */
export type MergeRequestState = z.infer<typeof MergeRequestStateSchema>;

/** Who asked: a person with read access, or the agent under `ask`. */
export const MergeRequestOriginSchema = z.enum(['person', 'agent']);

/** Who asked, see {@link MergeRequestOriginSchema}. */
export type MergeRequestOrigin = z.infer<typeof MergeRequestOriginSchema>;

/** Longest note or decline reason, in characters. */
export const MAX_MERGE_REQUEST_NOTE_LENGTH = 1000;

/** Schema of a merge request card in the session timeline. */
export const MergeRequestSchema = z.object({
  id: IdSchema,
  origin: MergeRequestOriginSchema,
  /** Display name of the person who asked; null for the agent. */
  requesterName: z.string().max(320).nullable(),
  method: MergeMethodSchema,
  /** Number of the pull request. */
  pullRequestNumber: z.int().min(1),
  /** The head commit the request is for; it expires when the head moves. */
  headSha: GitShaSchema,
  /** The requester's note, or null. */
  note: z.string().max(MAX_MERGE_REQUEST_NOTE_LENGTH).nullable(),
  state: MergeRequestStateSchema,
  /** Display name of the person who decided, or null. */
  deciderName: z.string().max(320).nullable(),
  /** Decline reason, expiry or failure explanation; null otherwise. */
  message: z.string().max(MAX_MERGE_REQUEST_NOTE_LENGTH).nullable(),
  /** Session seq the card follows in the timeline. */
  afterSeq: z.int().nonnegative(),
  createdAt: TimestampSchema,
  decidedAt: TimestampSchema.nullable(),
});

/** A merge request, see {@link MergeRequestSchema}. */
export type MergeRequest = z.infer<typeof MergeRequestSchema>;

/** Schema of `POST /api/sessions/:id/merge-requests`: a person asks for a merge. */
export const CreateMergeRequestSchema = z.strictObject({
  method: MergeMethodSchema,
  expectedHeadSha: GitShaSchema,
  /** The pull request the reader saw; the request is for it and this head only. */
  pullRequestNumber: z.int().min(1),
  note: z.string().trim().max(MAX_MERGE_REQUEST_NOTE_LENGTH).optional(),
});

/** Body of a merge request, see {@link CreateMergeRequestSchema}. */
export type CreateMergeRequest = z.infer<typeof CreateMergeRequestSchema>;

/**
 * Schema of `POST /api/sessions/:id/merge-requests/:requestId`: approve (the
 * server merges, with `method` or the request's own) or decline, with a
 * reason.
 */
export const MergeRequestDecisionSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('approve'), method: MergeMethodSchema.optional() }),
  z.strictObject({
    decision: z.literal('decline'),
    reason: z.string().trim().min(1).max(MAX_MERGE_REQUEST_NOTE_LENGTH),
  }),
]);

/** A decision on a merge request, see {@link MergeRequestDecisionSchema}. */
export type MergeRequestDecision = z.infer<typeof MergeRequestDecisionSchema>;

/** Runner-token route of the agent's merge command. */
export const RUNNER_MERGE_ROUTE = '/api/runner/sessions/:sessionId/merge';

/**
 * Builds the runner route of the agent's merge command.
 * @param sessionId - Session attached to the runner's sandbox.
 * @returns The path relative to the server's base URL.
 */
export function runnerMergePath(sessionId: string): string {
  return RUNNER_MERGE_ROUTE.replace(':sessionId', encodeURIComponent(sessionId));
}

/** Schema of the agent's merge command, sent by the runner. */
export const RunnerMergeInputSchema = z.strictObject({
  /** Idempotency key: a retry with the same id gets the same answer. */
  id: IdSchema,
  /** Method; absent: the project's default. */
  method: MergeMethodSchema.optional(),
  /** Head commit the agent expects; absent: the current head. */
  expectedHeadSha: GitShaSchema.optional(),
});

/** The agent's merge command, see {@link RunnerMergeInputSchema}. */
export type RunnerMergeInput = z.infer<typeof RunnerMergeInputSchema>;

/**
 * Schema of the server's answer to the agent's merge command.
 *
 * @remarks
 * `merged`: done (`auto`). `pending`: a person must approve (`ask`);
 * `requestId` names the card. `refused`: `code` and `message` say why.
 */
export const RunnerMergeOutcomeSchema = z.object({
  outcome: z.enum(['merged', 'pending', 'refused']),
  message: z.string(),
  code: MergeErrorCodeSchema.nullable(),
  requestId: IdSchema.nullable(),
  sha: GitShaSchema.nullable(),
});

/** The answer to the agent's merge command, see {@link RunnerMergeOutcomeSchema}. */
export type RunnerMergeOutcome = z.infer<typeof RunnerMergeOutcomeSchema>;

/** Name of the merge command on the agent's `PATH`. */
export const MERGE_TOOL_NAME = 'orch-merge';

/**
 * Audit actions of merges: a merge (by a person or the server for the
 * agent), a merge request, and a decision on one. Refusals are recorded with
 * the outcome `denied`, failures of the host with `failure`.
 */
export const MERGE_AUDIT_ACTIONS = [
  'pull_request.merge',
  'pull_request.merge_request',
  'pull_request.merge_decide',
] as const;
