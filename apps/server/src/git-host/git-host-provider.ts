import type { IssueTrackerProvider } from '../issue-trackers/issue-tracker-provider.js';
import type {
  MergeMethod,
  PullRequestChecksSource,
  RenderedMarkdown,
  SandboxTokenLookup,
} from '@app/protocol';

/** Injection token of the configured {@link GitHostProvider}. */
export const GIT_HOST_PROVIDER = Symbol('GIT_HOST_PROVIDER');

/** Names a repository on the git host. */
export interface RepositoryRef {
  /** Provider repository id when the caller pinned a resolved repository. */
  id?: string;
  /** Account (user or organisation) owning the repository. */
  owner: string;
  /** Repository name, without the owner. */
  name: string;
}

/** Access level of one permission. `write` includes `read`. */
export type AccessLevel = 'read' | 'write';

/**
 * What a repository credential may do. Absent means no access.
 *
 * @remarks
 * Ask for the least that the caller needs: `contents: 'write'` and
 * `pullRequests: 'write'` for a worker that pushes a branch and opens a pull
 * request, `contents: 'read'` for a clone. Reading repository metadata is
 * always included. A host that cannot grant exactly this set refuses the
 * request instead of granting more.
 */
export interface RepositoryPermissions {
  /** Repository content: git fetch (`read`) and push (`write`). */
  contents?: AccessLevel;
  /** Pull requests, their reviews and review comments. */
  pullRequests?: AccessLevel;
  /** Check runs (CI results reported by apps). */
  checks?: AccessLevel;
  /** Commit statuses. */
  statuses?: AccessLevel;
  /** CI workflow runs and their logs. */
  actions?: AccessLevel;
  /** Changing CI workflow files; hosts only know `write` here. */
  workflows?: 'write';
}

/** Options accepted by every {@link GitHostProvider} operation. */
export interface GitHostCallOptions {
  /** Aborts the operation, including waits between retries. */
  signal?: AbortSignal;
  /**
   * Receives the validator of the answer a read operation returns: an opaque
   * text that changes whenever the answer does (the host's ETags), or null
   * when the host gave none. A caller that stores the answer keeps the
   * validator with its copy: while a later read reports the same one, the
   * copy is current. Called once, before the operation resolves; never for
   * an operation that fails or writes.
   */
  onValidator?: (validator: string | null) => void;
  /**
   * Asks a read of a pull request for the host's own rendering of its
   * description too ({@link PullRequest.rendered}), for the view that draws
   * it. The answer is then read anew, never confirmed from a cache: a signed
   * image address in it is short-lived. A host that has no such rendering
   * ignores it.
   */
  rendered?: boolean;
}

/** Asks for a credential limited to one repository. */
export interface RepositoryCredentialRequest extends GitHostCallOptions {
  /** Rechecks the canonical path the provider resolved immediately before minting. */
  authorizeRepository?: (repository: RepositoryRef) => void;
  /** The one repository the credential is valid for. */
  repository: RepositoryRef;
  /** Permissions of the credential; at least one. */
  permissions: RepositoryPermissions;
  /** Allow read-only GitLab API access on a confined project token for the CLI. */
  gitLabReadApi?: true;
  /**
   * Issues a new credential instead of a cached one. Use it after the host
   * rejected the previous one (revoked, or expired early).
   */
  fresh?: boolean;
  /**
   * Issues a credential for this caller alone: never one from the cache,
   * never kept in it, and never the one a concurrent request receives. For
   * a credential handed to one consumer outside the server (a sandbox), so
   * that no two consumers ever hold the same token: one of them leaking or
   * losing its token then says nothing about the others, and revoking it
   * cuts nobody else off. Always a new credential, so `fresh` adds nothing.
   */
  exclusive?: boolean;
  /**
   * The caller's current token of this repository, to rotate instead of
   * issuing a new one, on a host that rotates tokens (GitLab's project
   * access tokens: the rotation revokes it at once and keeps its bot user).
   * Only a token that is not revoked yet: rotating a revoked token makes
   * GitLab revoke its whole family. When the rotation is refused, a new
   * token is issued instead. Hosts that cannot rotate ignore it.
   */
  rotate?: ProviderTokenRef;
}

/**
 * Names a token the host can revoke by id: a GitLab deploy token or project
 * access token handed to a sandbox.
 */
export interface ProviderTokenRef {
  /** Kind of token, which selects the host's endpoint. */
  kind: 'deploy_token' | 'project_access_token';
  /** The host's numeric id of the project the token belongs to. */
  projectId: string;
  /** The host's id of the token (never its value). */
  tokenId: string;
}

/** A token the host can revoke, as {@link RepositoryCredential.providerToken} reports it. */
export interface ProviderToken extends ProviderTokenRef {
  /** When the host stops accepting the token, including GitLab's date-based expiry for push. */
  expiresAt: Date;
}

/**
 * What a revocation of a {@link ProviderTokenRef} found, for
 * `sandboxTokenRevocationState`.
 */
export interface ProviderTokenRevocation {
  /** HTTP status of the revocation's answer; null when none came. */
  deleteStatus: number | null;
  /** What a lookup found after a 404; null when none was made. */
  lookup: SandboxTokenLookup | null;
}

/**
 * A short-lived credential for one repository.
 *
 * @remarks
 * `token` is a secret: pass it to the one consumer that needs it and nowhere
 * else. Persist only the encrypted revocation copy when the host needs
 * the original bearer. Its value
 * is registered with the server's redactor when it is issued, so a log line
 * or a stored event that contains it shows `[redacted]`.
 */
export interface RepositoryCredential {
  /** Username to present with the token for git over HTTPS. */
  username: string;
  /** The token (HTTPS password, or bearer token of the host's API). */
  token: string;
  /** When the host stops accepting the token. */
  expiresAt: Date;
  /** The repository it is valid for, as the host names it. */
  repository: RepositoryRef;
  /** The permissions it carries. */
  permissions: RepositoryPermissions;
  /**
   * The host's own id and expiry of the token, when the host can revoke it
   * by id (GitLab): the caller records it, never the value, and schedules
   * its revocation.
   */
  providerToken?: ProviderToken;
  /** Issuer's API URL when an exclusive GitHub token must authenticate its own revocation. */
  githubInstallationApiUrl?: string;
  /** True when the token replaced {@link RepositoryCredentialRequest.rotate}, which the host revoked. */
  rotated?: boolean;
}

/** A repository, as the host describes it. */
export interface Repository {
  /** Host identifier; stable across renames. */
  id: string;
  /** Owning account. */
  owner: string;
  /** Avatar URL of the owning account, when supplied by the host. */
  ownerAvatarUrl?: string;
  /** Repository name. */
  name: string;
  /** False when anyone can read it. */
  private: boolean;
  /** True when the host made it read-only. */
  archived: boolean;
  /** Branch pull requests target by default. */
  defaultBranch: string;
  /** HTTPS URL for git clone, fetch and push. */
  cloneUrl: string;
  /** Web page of the repository. */
  url: string;
}

/** A branch of a repository, as the host reports it. */
export interface Branch {
  /** Branch name. */
  name: string;
  /** Commit the branch points at. */
  sha: string;
}

/** One side of a pull request. */
export interface PullRequestBranch {
  /** Branch name. */
  ref: string;
  /** Commit the branch points at. */
  sha: string;
  /** Repository holding the branch; null when it was deleted (a removed fork). */
  repository: RepositoryRef | null;
}

/** A pull request, with the fields every host listing provides. */
export interface PullRequest {
  /** Host identifier; stable across renames and transfers of its repository. */
  id: string;
  /** Number within the repository. */
  number: number;
  /** Web page of the pull request. */
  url: string;
  /** Title. */
  title: string;
  /** Description; null when empty. */
  body: string | null;
  /**
   * What the host's own rendering resolved in `body` (where it serves each
   * image from, which texts it linked): only when the read asked for it
   * ({@link GitHostCallOptions.rendered}) and the host says (GitHub).
   */
  rendered?: RenderedMarkdown;
  /** `merged` is a closed pull request whose commits reached the base branch. */
  state: 'open' | 'closed' | 'merged';
  /** True while it is marked as not ready for review. */
  draft: boolean;
  /** Login of the account that opened it; null when the account is gone. */
  author: string | null;
  /** Branch with the changes. */
  head: PullRequestBranch;
  /** Branch the changes go into. */
  base: PullRequestBranch;
  /** Creation time (ISO 8601). */
  createdAt: string;
  /** Last change (ISO 8601). */
  updatedAt: string;
  /** When it was closed or merged (ISO 8601), otherwise null. */
  closedAt: string | null;
  /** When it was merged (ISO 8601), otherwise null. */
  mergedAt: string | null;
}

/**
 * Whether a pull request can be merged, as the host last computed it.
 *
 * @remarks
 * Hosts compute this in the background after every push. `mergeable: null`
 * with `state: 'unknown'` means the answer is not ready: read the pull
 * request again a little later.
 */
export interface Mergeability {
  /** True when head merges into base without conflict; null while the host computes it. */
  mergeable: boolean | null;
  /**
   * - `clean`: can be merged now.
   * - `unstable`: no conflict, but a check failed or is still running.
   * - `blocked`: a branch rule (required review or check) forbids the merge.
   * - `behind`: the head branch must be updated with the base branch first.
   * - `conflicting`: conflicts with the base branch.
   * - `draft`: the pull request is a draft.
   * - `unknown`: not computed yet, or a state this server does not know.
   */
  state: 'clean' | 'unstable' | 'blocked' | 'behind' | 'conflicting' | 'draft' | 'unknown';
}

/** A pull request read on its own: {@link PullRequest} plus what listings omit. */
export interface PullRequestDetails extends PullRequest {
  /** Whether it can be merged. */
  mergeability: Mergeability;
  /** Number of commits; null when the host does not report it. */
  commitCount: number | null;
  /** Lines added; null when the host does not report it. */
  additions: number | null;
  /** Lines removed; null when the host does not report it. */
  deletions: number | null;
  /** Files changed; null when the host does not report it. */
  changedFiles: number | null;
  /**
   * Where the checks of this pull request are read
   * ({@link GitHostProvider.listPullRequestChecks}): its head commit on
   * GitHub, its head pipeline on GitLab, or none.
   */
  checksSource: PullRequestChecksSource;
}

/** Selects pull requests by their head branch. */
export interface PullRequestHeadQuery {
  /** Head branch name. */
  branch: string;
  /** Account owning the head branch; the repository's owner when absent (a fork has another). */
  owner?: string;
  /** `open` (default) or every state. */
  state?: 'open' | 'all';
}

/** A pull request to open. */
export interface NewPullRequest {
  /** Title. */
  title: string;
  /** Head branch, in the same repository. */
  head: string;
  /** Base branch. */
  base: string;
  /** Description. */
  body?: string;
  /** Opens it as a draft. */
  draft?: boolean;
}

/**
 * What {@link GitHostProvider.updatePullRequest} changes: absent fields stay
 * as they are.
 */
export interface PullRequestUpdate {
  /** New title. */
  title?: string;
  /** New description. */
  body?: string;
  /** True: back to draft; false: ready for review. */
  draft?: boolean;
}

/** What {@link GitHostProvider.mergePullRequest} merges, and how. */
export interface MergePullRequestInput {
  /** Merge method; the repository must allow it. */
  method: MergeMethod;
  /**
   * The head commit the caller checked. The host refuses the merge when the
   * head moved since (`head_moved`), so nobody merges a commit they did not see.
   */
  expectedHeadSha: string;
  /** Title of the merge or squash commit; absent: the host's default. */
  title?: string;
  /** Message of the merge or squash commit; absent: the host's default. */
  message?: string;
}

/** The answer of a merge. */
export interface MergeOutcome {
  /** The commit the merge produced, when the host names it. */
  sha: string | null;
}

/**
 * Why the host refused a merge.
 *
 * - `head_moved`: the head is no longer the expected commit (GitHub 409,
 *   GitLab 409).
 * - `not_mergeable`: closed, draft, conflicting, blocked by a rule of the
 *   repository, checks required (GitHub 405, GitLab 405/406/422).
 * - `method_not_allowed`: the repository does not allow the merge method.
 * - `forbidden`: the server's identity lacks a permission, for example
 *   GitHub's `workflows` for a pull request that changes
 *   `.github/workflows/*`.
 */
export type MergeRefusalReason =
  'head_moved' | 'not_mergeable' | 'method_not_allowed' | 'forbidden';

/** A commit of a pull request. */
export interface PullRequestCommit {
  /** Commit id. */
  sha: string;
  /** Full commit message. */
  message: string;
  /** Author name recorded in the commit; null when absent. */
  authorName: string | null;
  /** Host login of the author; null when the commit matches no account. */
  authorLogin: string | null;
  /** Author date (ISO 8601); null when absent. */
  authoredAt: string | null;
  /** Web page of the commit. */
  url: string;
}

/** A file a pull request changes, as the host lists it. */
export interface PullRequestFileChange {
  /** Path after the change (the old path of a removed file). */
  path: string;
  /** Path before a rename; null otherwise. */
  previousPath: string | null;
  /** Kind of change; a copy counts as added, a mode change as modified. */
  status: 'added' | 'modified' | 'removed' | 'renamed';
  /** Lines added; null when the host does not say. */
  additions: number | null;
  /** Lines removed; null when the host does not say. */
  deletions: number | null;
}

/** A check run: one CI job result reported on a commit. */
export interface CheckRun {
  /** Host identifier. */
  id: string;
  /** Name shown to users. */
  name: string;
  /** Commit it ran on. */
  headSha: string;
  /** Progress. */
  status: 'queued' | 'in_progress' | 'completed';
  /**
   * Result once `completed`, otherwise null. `unknown` is a result this
   * server does not know: never treat it as a success.
   */
  conclusion:
    | 'success'
    | 'failure'
    | 'neutral'
    | 'cancelled'
    | 'skipped'
    | 'timed_out'
    | 'action_required'
    | 'stale'
    | 'unknown'
    | null;
  /** Slug of the app that reported it (for example the host's own CI); null when unknown. */
  app: string | null;
  /** Web page of the run; null when absent. */
  url: string | null;
  /** Short result title written by the app; null when absent. */
  title: string | null;
  /** Result summary written by the app (Markdown); null when absent. */
  summary: string | null;
  /** Start time (ISO 8601); null when not started. */
  startedAt: string | null;
  /** End time (ISO 8601); null when not completed. */
  completedAt: string | null;
}

/** A commit status: the latest result one context reported on a commit. */
export interface CommitStatus {
  /** Name of the reporting context. */
  context: string;
  /** Result. */
  state: 'success' | 'failure' | 'error' | 'pending';
  /** Short text written by the reporter; null when absent. */
  description: string | null;
  /** Link to the details; null when absent. */
  targetUrl: string | null;
  /** Last report time (ISO 8601). */
  updatedAt: string;
}

/**
 * The commit statuses of a ref, combined by the host.
 *
 * @remarks
 * Check runs are separate ({@link GitHostProvider.listCheckRuns}). A commit
 * without any status is reported `pending` with an empty list.
 */
export interface CombinedStatus {
  /** Commit the ref resolved to. */
  sha: string;
  /** `failure` when any context failed or errored, `pending` when one is pending or none exists. */
  state: 'success' | 'failure' | 'pending';
  /** Latest status of each context. */
  statuses: CommitStatus[];
}

/**
 * The checks of a pull request, read from its {@link PullRequestChecksSource}.
 *
 * @remarks
 * The shapes of a commit's checks: check runs and the combined commit
 * status. A part is null when the server's identity may not read it (a
 * permission the host refused), so the caller leaves it out instead of
 * failing the whole read.
 */
export interface PullRequestChecks {
  /** The latest check run of each name; null when they could not be read. */
  checkRuns: CheckRun[] | null;
  /** The combined commit status; null when it could not be read. */
  status: CombinedStatus | null;
}

/** Options of {@link GitHostProvider.listPullRequestChecks}. */
export interface PullRequestChecksOptions {
  /** Aborts the reads. */
  signal?: AbortSignal;
  /** Receives the validator of the check runs answer (see {@link GitHostCallOptions.onValidator}). */
  onCheckRunsValidator?: (validator: string | null) => void;
  /** Receives the validator of the commit statuses answer. */
  onStatusValidator?: (validator: string | null) => void;
  /**
   * Reads one part, or skips it: called with the part and its read; returns
   * the part's value, or null to leave it out (a permission the server's
   * identity lacks). Without it every part is read and every failure thrown.
   */
  readPart?: <T>(part: 'checkRuns' | 'statuses', read: () => Promise<T>) => Promise<T | null>;
}

/** A review of a pull request. */
export interface Review {
  /** Host identifier. */
  id: string;
  /** Reviewer login; null when the account is gone. */
  author: string | null;
  /** Verdict. `pending` is a review its author has not submitted yet. */
  state: 'approved' | 'changes_requested' | 'commented' | 'dismissed' | 'pending';
  /** Review text; empty when none. */
  body: string;
  /** Commit that was reviewed; null when unknown. */
  commitSha: string | null;
  /** Submission time (ISO 8601); null while pending. */
  submittedAt: string | null;
  /** Web page of the review; null when absent. */
  url: string | null;
}

/** A review comment: a comment on a line of a pull request's diff. */
export interface ReviewComment {
  /** Host identifier. */
  id: string;
  /** Review it belongs to; null for a comment outside a review. */
  reviewId: string | null;
  /** Comment it replies to; null for the first comment of a thread. */
  inReplyToId: string | null;
  /** Author login; null when the account is gone. */
  author: string | null;
  /** Comment text. */
  body: string;
  /** File the comment is on. */
  path: string;
  /** Line in the current diff; null when the comment is outdated or about the whole file. */
  line: number | null;
  /** Side of the diff: `left` is the base version; null when unknown. */
  side: 'left' | 'right' | null;
  /** Commit the comment currently applies to. */
  commitSha: string;
  /** Diff excerpt the comment was written on; null when absent. */
  diffHunk: string | null;
  /** Creation time (ISO 8601). */
  createdAt: string;
  /** Last edit (ISO 8601). */
  updatedAt: string;
  /** Web page of the comment. */
  url: string;
}

/**
 * Why a git host operation failed.
 *
 * - `not_configured`: no git host is configured on this server.
 * - `not_found`: the repository or object does not exist, or the server's
 *   identity on the host cannot see it (not installed on that repository).
 * - `unauthorized`: the host rejected the server's credentials.
 * - `forbidden`: the credentials are valid but lack the permission.
 * - `rate_limited`: the host's rate limit; `retryAt` says when to try again.
 * - `validation`: the host refused the request as invalid (bad input, or a
 *   conflict such as a pull request that already exists).
 * - `server`: the host failed (5xx) or answered something unusable.
 * - `transport`: no answer (network failure, or the caller aborted).
 * - `timeout`: no answer within the time limit.
 */
export type GitHostErrorKind =
  | 'not_configured'
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'validation'
  | 'server'
  | 'transport'
  | 'timeout';

/**
 * Error raised by every {@link GitHostProvider} operation.
 *
 * @remarks
 * The message names the operation and carries the host's reason. It never
 * contains a credential, and the underlying error is deliberately not
 * attached as `cause`, so no request detail (headers, tokens) can leak
 * through error serialization.
 */
export class GitHostError extends Error {
  /** Failure category; callers branch on it. */
  readonly kind: GitHostErrorKind;
  /** HTTP status of the host's answer, if it answered. */
  readonly status: number | null;
  /** For `rate_limited`: the earliest time a retry can succeed. */
  readonly retryAt: Date | null;

  /**
   * Creates the error.
   *
   * @param kind - Failure category.
   * @param message - Human-readable reason, free of credentials.
   * @param details - HTTP status and retry time, when known, and whether the
   *   host said the identity is not installed on the repository.
   */
  /**
   * True when the host said that the server's identity is not installed on
   * the repository (GitHub's 404 to `GET /repos/{owner}/{repo}/installation`,
   * with `kind` `not_found`): the server may then try the next connection of
   * the same host (docs/protocol.md, "Which connection serves a
   * repository"). Any other failure is that connection's answer.
   */
  readonly notInstalled: boolean;

  constructor(
    kind: GitHostErrorKind,
    message: string,
    details: { status?: number | null; retryAt?: Date | null; notInstalled?: boolean } = {},
  ) {
    super(message);
    this.name = 'GitHostError';
    this.kind = kind;
    this.status = details.status ?? null;
    this.retryAt = details.retryAt ?? null;
    this.notInstalled = details.notInstalled ?? false;
  }
}

/**
 * A pull request edit the host made only in part: the title and
 * description changed, then the draft change failed. The caller reports it
 * as such, not as an edit that changed nothing.
 */
export class GitHostPartialUpdate extends GitHostError {
  /**
   * Wraps the failure of the call that came after the text was written.
   * @param cause - The failure of the later call.
   */
  constructor(cause: GitHostError) {
    super(
      cause.kind,
      `The title and description were changed, but not the draft state: ${cause.message}`,
      { status: cause.status, retryAt: cause.retryAt },
    );
    this.name = 'GitHostPartialUpdate';
  }
}

/**
 * A refusal of a credential request after the host had issued a token that
 * the provider could not revoke: the token is not handed out, but it still
 * works until it is revoked or expires.
 *
 * @remarks
 * Kind `validation`: the request alone is refused (a read credential may
 * answer it instead). The caller records {@link UnsettledTokenError.providerToken}
 * and schedules its revocation, so a token never stays usable unseen: GitLab
 * issued a push token, its bot could not be confirmed External, and the
 * revocation of that token failed too.
 */
export class UnsettledTokenError extends GitHostError {
  /** The token the host issued and still accepts. */
  readonly providerToken: ProviderToken;

  /**
   * Creates the error.
   *
   * @param message - Why the request is refused, free of credentials.
   * @param providerToken - The token left to revoke.
   */
  constructor(message: string, providerToken: ProviderToken) {
    super('validation', message);
    this.name = 'UnsettledTokenError';
    this.providerToken = providerToken;
  }
}

/**
 * A merge the host refused, with the reason (kind `validation`, or
 * `forbidden` for a missing permission).
 */
export class GitHostMergeRefusal extends GitHostError {
  /** Why the host refused. */
  readonly reason: MergeRefusalReason;

  /**
   * Creates the error.
   *
   * @param reason - Why the host refused.
   * @param message - The host's reason, free of credentials.
   * @param status - HTTP status of the host's answer, when it answered.
   */
  constructor(reason: MergeRefusalReason, message: string, status: number | null = null) {
    super(reason === 'forbidden' ? 'forbidden' : 'validation', message, { status });
    this.name = 'GitHostMergeRefusal';
    this.reason = reason;
  }
}

/**
 * The git hosting service the server works with: issues short-lived
 * repository credentials and reads and opens pull requests.
 *
 * @remarks
 * A pluggable interface, like `SandboxProvider`: the rest of the server
 * depends on it, never on a host's API. Implementations:
 * `GitHubGitHostProvider` (a GitHub App), and `UnconfiguredGitHostProvider`
 * when no host is configured. Selected by `ORCH_GIT_HOST`.
 *
 * Every operation rejects with a {@link GitHostError}. Read operations are
 * safe to call often: implementations revalidate with the host instead of
 * downloading unchanged data again. Nothing is kept except rebuildable
 * caches; state that matters belongs in Postgres, written by the caller.
 */
export interface GitHostProvider {
  /** Issue operations when the host exposes a repository issue tracker. */
  issueTracker?(repository: RepositoryRef): IssueTrackerProvider;
  /** Host name, for example `github`; `none` when no host is configured. */
  readonly name: string;

  /** False when no git host is configured: every operation then fails with `not_configured`. */
  readonly configured: boolean;

  /**
   * Names the repository a clone URL designates on this host, without
   * asking the host.
   *
   * @remarks
   * The one place that decides whether a URL belongs to this host. A
   * credential of this host must never be issued for a URL that is not
   * its own: git sends a credential to the host of the URL it asked about,
   * so a URL on another host with the same owner and name would carry the
   * token there. Null for another host, another scheme than `https`, a URL
   * with credentials, a query or a fragment, and a path that is not a
   * repository of this host. Always null when no host is configured.
   */
  repositoryOf(repoUrl: string): RepositoryRef | null;

  /**
   * Issues a credential valid for one repository and exactly the requested
   * permissions, for the shortest lifetime the host offers. A cached one is
   * returned while it stays valid long enough to be used, unless the
   * request is `fresh` or `exclusive`.
   */
  issueRepositoryCredential(request: RepositoryCredentialRequest): Promise<RepositoryCredential>;

  /**
   * Revokes a token this provider issued with a
   * {@link RepositoryCredential.providerToken}, and says what the host
   * answered. After a 404 it looks the token up, since a host can answer 404
   * for a project the server's identity no longer sees while the token
   * still works. Only on hosts that revoke by id (GitLab).
   */
  revokeRepositoryCredential?(
    token: ProviderTokenRef,
    options?: GitHostCallOptions,
  ): Promise<ProviderTokenRevocation>;

  /** Reads a repository. */
  getRepository(repository: RepositoryRef, options?: GitHostCallOptions): Promise<Repository>;

  /**
   * Reads a branch. Null when the repository has no such branch (nothing
   * was pushed to it yet); a repository the server cannot see fails with
   * `not_found`, like every other operation.
   */
  getBranch(
    repository: RepositoryRef,
    branch: string,
    options?: GitHostCallOptions,
  ): Promise<Branch | null>;

  /**
   * Verifies that the host requires current-head approval before merging into a branch.
   * @param repository - Canonical repository.
   * @param branch - Base branch of worker pull requests.
   * @param options - Host call deadline.
   * @returns True when the branch requires approval and allows no bypass.
   */
  requiresPullRequestReview?(
    repository: RepositoryRef,
    branch: string,
    options?: GitHostCallOptions,
  ): Promise<boolean>;

  /** Reads one pull request, with its mergeability. */
  getPullRequest(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails>;

  /** Lists the pull requests of a head branch, newest first. Empty when there is none. */
  findPullRequestsByHead(
    repository: RepositoryRef,
    head: PullRequestHeadQuery,
    options?: GitHostCallOptions,
  ): Promise<PullRequest[]>;

  /**
   * Opens a pull request. Fails with `validation` when the head branch does
   * not exist or already has an open pull request for the same base.
   */
  createPullRequest(
    repository: RepositoryRef,
    input: NewPullRequest,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails>;

  /**
   * Changes the title, description or draft state of an open pull request.
   * Optional: without it the agent's edit of its pull request is refused as
   * unsupported.
   *
   * @throws GitHostError when the host refuses or fails.
   */
  updatePullRequest?(
    repository: RepositoryRef,
    number: number,
    input: PullRequestUpdate,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails>;

  /**
   * Lists the files a pull request changes, in the host's order. Optional:
   * a host without it leaves the pull request view's file list out.
   */
  listPullRequestFiles?(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestFileChange[]>;

  /**
   * Merges an open pull request, only at the expected head commit.
   *
   * @remarks
   * Never retried by the provider: a merge whose answer was lost may have
   * happened. The caller re-reads the pull request instead.
   *
   * @throws GitHostMergeRefusal when the host refused the merge.
   */
  mergePullRequest(
    repository: RepositoryRef,
    number: number,
    input: MergePullRequestInput,
    options?: GitHostCallOptions,
  ): Promise<MergeOutcome>;

  /**
   * Reads which merge methods the repository allows, in `MERGE_METHODS`
   * order. Null when the host does not tell the server's identity.
   */
  readMergeMethods(
    repository: RepositoryRef,
    options?: GitHostCallOptions,
  ): Promise<MergeMethod[] | null>;

  /**
   * Reads the login of a commit's author on the host: who pushed a head the
   * pull request's commit list does not reach (GitHub lists at most 250).
   * Null when the host names no account for it. Optional: a host without it
   * leaves the author unknown.
   */
  readCommitAuthor?(
    repository: RepositoryRef,
    sha: string,
    options?: GitHostCallOptions,
  ): Promise<string | null>;

  /** Lists the commits of a pull request, oldest first. */
  listPullRequestCommits(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestCommit[]>;

  /** Lists the latest check run of each name on a commit, branch or tag. */
  listCheckRuns(
    repository: RepositoryRef,
    ref: string,
    options?: GitHostCallOptions,
  ): Promise<CheckRun[]>;

  /** Reads the combined commit status of a commit, branch or tag. */
  getCombinedStatus(
    repository: RepositoryRef,
    ref: string,
    options?: GitHostCallOptions,
  ): Promise<CombinedStatus>;

  /**
   * Reads the checks of a pull request from its `checksSource`
   * ({@link PullRequestDetails.checksSource}): the head commit's check runs
   * and statuses on GitHub, the head pipeline's jobs on GitLab. Both parts
   * are null for a source of kind `none`.
   *
   * @remarks
   * The pull request sync calls it with the pull request it just read, never
   * with a branch's head alone (docs/protocol.md, "The server side").
   */
  listPullRequestChecks(
    repository: RepositoryRef,
    pullRequest: Pick<PullRequestDetails, 'number' | 'checksSource'>,
    options?: PullRequestChecksOptions,
  ): Promise<PullRequestChecks>;

  /** Lists the reviews of a pull request, oldest first. */
  listReviews(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<Review[]>;

  /** Lists the review comments of a pull request, oldest first. */
  listReviewComments(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<ReviewComment[]>;
}
