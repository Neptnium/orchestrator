import { randomBytes } from 'node:crypto';
import {
  APP_SLUG,
  MERGE_METHODS,
  type MergeMethod,
  gitLabCheckSource,
  type GitLabPushConfinement,
  repositoryHostOf,
  type SandboxTokenLookup,
  sandboxTokenRevocationState,
  sourceControlRepositoryOf,
  type SourceControlRepositoryInventory,
} from '@app/protocol';
import { z } from 'zod';
import {
  type Branch,
  type CheckRun,
  type CombinedStatus,
  type GitHostCallOptions,
  GitHostError,
  GitHostMergeRefusal,
  type GitHostProvider,
  type MergeOutcome,
  type MergePullRequestInput,
  type NewPullRequest,
  type ProviderTokenRef,
  type ProviderTokenRevocation,
  type PullRequest,
  type PullRequestChecks,
  type PullRequestChecksOptions,
  type PullRequestCommit,
  type PullRequestDetails,
  type PullRequestHeadQuery,
  type PullRequestUpdate,
  type Repository,
  type RepositoryCredential,
  type RepositoryCredentialRequest,
  type RepositoryRef,
  type Review,
  type ReviewComment,
  UnsettledTokenError,
  type PullRequestFileChange,
} from '../git-host/git-host-provider.js';
import { GitLabHttp, type GitLabHttpOptions, type GitLabLogger } from './gitlab-http.js';
import {
  AdminUserSchema,
  ApprovalsSchema,
  BranchSchema,
  CommitSchema,
  CommitStatusSchema,
  CurrentUserSchema,
  DeployTokenSchema,
  DeployTokenStateSchema,
  DiscussionSchema,
  JobSchema,
  MergedMergeRequestSchema,
  MergeRequestSchema,
  parseGitLab,
  ProjectAccessTokenSchema,
  ProjectAccessTokenStateSchema,
  ProjectSchema,
  repositoryRefOf,
  ReviewerSchema,
  toCheckRun,
  toPullRequest,
  toPullRequestCommit,
  toPullRequestDetails,
  toRepository,
  toReviewComments,
  toReviews,
  VersionSchema,
} from './gitlab-schemas.js';

/** The prefixes GitLab reads as a draft merge request. */
const DRAFT_PREFIX = /^\s*(?:\[draft\]|\(draft\)|draft:|draft\s+-|wip:)\s*/i;
/**
 * Username git presents with a project access token over HTTPS: GitLab
 * accepts any non-blank one and only checks the token.
 */
export const GITLAB_PROJECT_TOKEN_USERNAME = 'project-access-token';

/** GitLab's Developer access level: what a sandbox's push token gets. */
const DEVELOPER_ACCESS_LEVEL = 30;

/** How long a sandbox token is announced to live (`expiresAt`), in milliseconds; revoked then. */
export const GITLAB_SANDBOX_TOKEN_LIFETIME_MS = 60 * 60 * 1000;

/** Least time between issuance and a GitLab project access token's UTC expiry date. */
const GITLAB_EXPIRY_DATE_MARGIN_MS = 2 * 60 * 60 * 1000;

/** One day, in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Items asked per page: GitLab's maximum. */
const PAGE_SIZE = 100;
const MAX_PROJECT_INVENTORY_PAGES = 10;
const ProjectInventorySchema = z.array(z.object({ path_with_namespace: z.string() }));

/** Most nested groups above a project (GitLab's limit). */
const MAX_GROUP_DEPTH = 20;

/**
 * Where an OAuth access token comes from: the connection's stored grant,
 * refreshed when needed.
 */
export interface GitLabTokenSource {
  /**
   * Returns an access token with more than the refresh margin left,
   * refreshing it first when it has less.
   *
   * @throws GitHostError `unauthorized` when the grant can no longer be
   *   refreshed (the connection needs a new authorization).
   */
  accessToken(signal?: AbortSignal): Promise<string>;
  /**
   * Called after GitLab answered 401 to `rejected`: refreshes the grant
   * (unless another caller already replaced that token) and returns the
   * current access token.
   *
   * @throws GitHostError `unauthorized` when the grant can no longer be refreshed.
   */
  renew(rejected: string, signal?: AbortSignal): Promise<string>;
}

/** Settings of a {@link GitLabGitHostProvider}. */
export interface GitLabGitHostProviderOptions {
  /** The GitLab's base URL (its origin), for example `https://gitlab.com`. */
  baseUrl: string;
  /** The connection's OAuth access tokens. */
  tokens: GitLabTokenSource;
  /** GitLab's version at the connection's last check (`details.version`); null when unknown. */
  version: string | null;
  /**
   * How GitLab confines push credentials for this connection, as verified at
   * its last check (`details.pushConfinement`); null: no push credential.
   */
  pushConfinement: GitLabPushConfinement | null;
  /** `User-Agent` header of every call. */
  userAgent: string;
  /** Logger. Never receives a token or a response body. */
  logger?: GitLabLogger;
  /** Removes known secrets from host-provided text put in error messages. */
  redact?: (text: string) => string;
  /** Called with every sandbox token GitLab issues, before anything else can see it. */
  registerSecret?: (token: string, expiresAt: Date) => void;
  /**
   * Called when a token's bot user could not be marked External and read
   * back so: the connection should be checked again at once.
   */
  onExternalNotConfirmed?: () => void;
  /** Transport limits and its `sleep` seam. */
  http?: Pick<
    GitLabHttpOptions,
    'timeoutMs' | 'maxRetries' | 'maxRetryWaitMs' | 'maxPages' | 'sleep'
  >;
  /** Clock, milliseconds since the epoch (tests replace it). */
  now?: () => number;
}

/**
 * Computes the first UTC expiry date at least two hours from issuance of a
 * project access token. The revocation job enforces its advertised hour.
 *
 * @param now - Current time, milliseconds since the epoch.
 * @returns The date as GitLab takes it (`YYYY-MM-DD`) and its midnight.
 */
export function gitLabTokenExpiry(now: number): { date: string; expiresAt: Date } {
  const midnight = Math.ceil((now + GITLAB_EXPIRY_DATE_MARGIN_MS) / DAY_MS) * DAY_MS;
  const expiresAt = new Date(midnight);
  return { date: expiresAt.toISOString().slice(0, 10), expiresAt };
}

/** One entry of `GET /projects/:id/merge_requests/:iid/diffs`. */
const MergeRequestDiffSchema = z.object({
  old_path: z.string().min(1),
  new_path: z.string().min(1),
  new_file: z.boolean(),
  renamed_file: z.boolean(),
  deleted_file: z.boolean(),
  diff: z.string().optional(),
  too_large: z.boolean().nullish(),
});

/**
 * Maps a merge request diff entry to a changed file, counting its lines.
 *
 * @param entry - The diff entry.
 * @returns The changed file.
 */
function toFileChange(entry: z.infer<typeof MergeRequestDiffSchema>): PullRequestFileChange {
  const status: PullRequestFileChange['status'] = entry.new_file
    ? 'added'
    : entry.deleted_file
      ? 'removed'
      : entry.renamed_file
        ? 'renamed'
        : 'modified';
  let additions: number | null = null;
  let deletions: number | null = null;
  if (entry.diff !== undefined && entry.too_large !== true) {
    additions = 0;
    deletions = 0;
    for (const line of entry.diff.split('\n')) {
      // GitLab's diff starts at the first hunk: no `+++`/`---` file headers.
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }
  return {
    path: entry.deleted_file ? entry.old_path : entry.new_path,
    previousPath: entry.renamed_file ? entry.old_path : null,
    status,
    additions,
    deletions,
  };
}

/**
 * {@link GitHostProvider} for one GitLab connection (gitlab.com or a
 * self-managed GitLab), acting as the user who authorized it.
 *
 * @remarks
 * Every call is `Authorization: Bearer <access token>` on `<baseUrl>/api/v4`
 * for the project named by its URL-encoded path; a 401 refreshes the grant
 * once ({@link GitLabTokenSource.renew}) and repeats the call. Transport
 * behaviour is {@link GitLabHttp}'s. The OAuth token never leaves the
 * server: sandboxes get project deploy tokens to read and, only under a
 * confinement verified at the connection's check, project access tokens to
 * push (docs/protocol.md, "Repository credentials on GitLab").
 */
export class GitLabGitHostProvider implements GitHostProvider {
  readonly name = 'gitlab';
  readonly configured = true;

  private readonly http: GitLabHttp;
  private readonly tokens: GitLabTokenSource;
  private readonly baseUrl: string;
  private readonly host: string;
  private readonly version: string | null;
  private readonly pushConfinement: GitLabPushConfinement | null;
  private readonly logger: GitLabLogger | undefined;
  private readonly registerSecret: (token: string, expiresAt: Date) => void;
  private readonly onExternalNotConfirmed: () => void;
  private readonly now: () => number;

  /**
   * Creates the provider. No network call is made until an operation runs.
   *
   * @param options - GitLab, grant, confinement and hooks into the server.
   */
  constructor(options: GitLabGitHostProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.host = repositoryHostOf(this.baseUrl);
    this.tokens = options.tokens;
    this.version = options.version;
    this.pushConfinement = options.pushConfinement;
    this.logger = options.logger;
    this.registerSecret = options.registerSecret ?? (() => undefined);
    this.onExternalNotConfirmed = options.onExternalNotConfirmed ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.http = new GitLabHttp({
      ...options.http,
      baseUrl: this.baseUrl,
      userAgent: options.userAgent,
      logger: options.logger,
      redact: options.redact,
      now: options.now,
    });
  }

  /**
   * Names the project a clone URL designates on this GitLab
   * (`sourceControlRepositoryOf`): the owner is its namespace path, nested
   * groups kept.
   *
   * @param repoUrl - Repository URL of a session or a project.
   * @returns Owner and name, or null when the URL is not a project of this GitLab.
   */
  repositoryOf(repoUrl: string): RepositoryRef | null {
    return sourceControlRepositoryOf('gitlab', this.host, repoUrl);
  }

  /**
   * Issues a sandbox credential for one project: a deploy token to read, a
   * project access token to push.
   *
   * @remarks
   * A new token per answer, so `fresh` and `exclusive` change nothing. A
   * push token is issued only under the connection's confinement; under
   * `external_bot` its bot user is marked External and read back before the
   * token is returned. A `rotate` request rotates the session's current
   * push token instead of creating one, and creates one when GitLab refuses
   * the rotation.
   *
   * @param request - Project, permissions (contents only) and the token to rotate.
   * @returns The credential, with the token's id and GitLab expiry.
   * @throws GitHostError `validation` for permissions other than contents,
   *   or when a bot could not be confirmed External (request-scoped: the
   *   token is revoked); `forbidden` when push is not confined here, when
   *   the user may not create the token (not a Maintainer, a tier without
   *   project access tokens), or when GitLab refuses the connection's OAuth
   *   token on that endpoint; `not_found` for a project the user cannot see.
   */
  async issueRepositoryCredential(
    request: RepositoryCredentialRequest,
  ): Promise<RepositoryCredential> {
    const granted = Object.entries(request.permissions).filter(([, level]) => level !== undefined);
    const contents = request.permissions.contents;
    if (granted.length !== 1 || contents === undefined) {
      throw new GitHostError(
        'validation',
        'A GitLab sandbox credential carries repository contents only',
      );
    }
    if ((contents === 'write' || request.gitLabReadApi === true) && this.pushConfinement === null) {
      throw new GitHostError(
        'forbidden',
        'GitLab cannot confine a push credential to one project for this connection',
      );
    }
    const signal = request.signal;
    const project = parseGitLab(
      ProjectSchema,
      await this.read(`/projects/${projectPath(request.repository)}`, signal),
      'project',
    );
    const projectId = String(project.id);
    if (request.repository.id !== undefined && request.repository.id !== projectId) {
      throw new GitHostError(
        'not_configured',
        'The resolved repository changed before credential issuance',
      );
    }
    const repository = { ...repositoryRefOf(project.path_with_namespace), id: projectId };
    request.authorizeRepository?.(repository);
    const now = this.now();
    const expiresAt = new Date(now + GITLAB_SANDBOX_TOKEN_LIFETIME_MS);
    if (contents === 'read' && request.gitLabReadApi !== true) {
      const created = parseGitLab(
        DeployTokenSchema,
        await this.write('POST', `/projects/${projectId}/deploy_tokens`, signal, {
          name: tokenName(),
          scopes: ['read_repository'],
          expires_at: expiresAt.toISOString(),
        }),
        'deploy token',
      );
      const providerExpiry = new Date(created.expires_at);
      this.registerSecret(created.token, providerExpiry);
      return {
        username: created.username,
        token: created.token,
        expiresAt: new Date(Math.min(expiresAt.getTime(), providerExpiry.getTime())),
        repository,
        permissions: { contents: 'read' },
        providerToken: {
          kind: 'deploy_token',
          projectId,
          tokenId: String(created.id),
          expiresAt: providerExpiry,
        },
      };
    }

    const expiry = gitLabTokenExpiry(now);
    let issued: z.output<typeof ProjectAccessTokenSchema> | null = null;
    let rotated = false;
    if (request.rotate !== undefined && request.rotate.kind === 'project_access_token') {
      issued = await this.rotateProjectToken(projectId, request.rotate, expiry.date, signal);
      rotated = issued !== null;
    }
    issued ??= await this.createProjectToken(
      projectId,
      expiry.date,
      signal,
      request.gitLabReadApi === true,
    );
    this.registerSecret(issued.token, expiry.expiresAt);
    if (this.pushConfinement === 'external_bot') {
      await this.confineBot(projectId, issued, rotated, expiry.expiresAt, signal);
    }
    return {
      username: GITLAB_PROJECT_TOKEN_USERNAME,
      token: issued.token,
      expiresAt,
      repository,
      permissions: { contents },
      providerToken: {
        kind: 'project_access_token',
        projectId,
        tokenId: String(issued.id),
        expiresAt: expiry.expiresAt,
      },
      rotated,
    };
  }

  /**
   * Revokes a sandbox token, and looks it up after a 404.
   *
   * @remarks
   * GitLab answers `404 Project Not Found` before it looks the token up when
   * the connection's user can no longer see the project, and the token may
   * still work. So after a 404 the project must answer and the token lookup
   * must answer 404 (`absent`) or show it revoked or expired (`inactive`);
   * otherwise the lookup is `unknown` (or `active`) and the revocation stays
   * pending (`sandboxTokenRevocationState`).
   *
   * @param token - The token's kind, project and id.
   * @param options - Abort signal.
   * @returns The revocation's status and the lookup.
   * @throws GitHostError only for a token reference that is not numeric.
   */
  async revokeRepositoryCredential(
    token: ProviderTokenRef,
    options?: GitHostCallOptions,
  ): Promise<ProviderTokenRevocation> {
    const path = tokenPath(token);
    try {
      const response = await this.call(options?.signal, (accessToken) =>
        this.http.request({
          method: 'DELETE',
          path,
          token: accessToken,
          signal: options?.signal,
          retryTransient: true,
        }),
      );
      return { deleteStatus: response.status, lookup: null };
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      if (error.status !== 404) return { deleteStatus: error.status, lookup: null };
    }
    return { deleteStatus: 404, lookup: await this.lookUpToken(token, options?.signal) };
  }

  /**
   * Reads a project.
   *
   * @param repository - The project.
   * @param options - Abort signal.
   * @returns The repository.
   */
  async getRepository(
    repository: RepositoryRef,
    options?: GitHostCallOptions,
  ): Promise<Repository> {
    const body = await this.read(`/projects/${projectPath(repository)}`, options?.signal);
    options?.onValidator?.(null);
    return toRepository(parseGitLab(ProjectSchema, body, 'project'));
  }

  /**
   * Reads a branch.
   *
   * @remarks
   * GitLab answers 404 for a missing branch and for a project the user
   * cannot see. Only the first is "no such branch": after a 404 the project
   * is read, and its own 404 is reported as `not_found`.
   *
   * @param repository - The project.
   * @param branch - Branch name.
   * @param options - Abort signal.
   * @returns The branch, or null when it does not exist.
   * @throws GitHostError `validation` for an invalid branch name.
   */
  async getBranch(
    repository: RepositoryRef,
    branch: string,
    options?: GitHostCallOptions,
  ): Promise<Branch | null> {
    const name = checkedRef(branch);
    const project = projectPath(repository);
    let body: unknown;
    try {
      body = await this.read(
        `/projects/${project}/repository/branches/${encodeURIComponent(name)}`,
        options?.signal,
      );
    } catch (error) {
      if (!(error instanceof GitHostError) || error.kind !== 'not_found') throw error;
      await this.read(`/projects/${project}`, options?.signal);
      return null;
    }
    const found = parseGitLab(BranchSchema, body, 'branch');
    return found.name === name ? { name, sha: found.commit.id } : null;
  }

  /**
   * Reads one merge request, with its mergeability and the source of its checks.
   *
   * @param repository - The project.
   * @param number - The merge request's `iid`.
   * @param options - Abort signal.
   * @returns The merge request.
   */
  async getPullRequest(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails> {
    const body = await this.read(
      `/projects/${projectPath(repository)}/merge_requests/${checkedNumber(number)}`,
      options?.signal,
    );
    options?.onValidator?.(null);
    return this.details(
      repository,
      parseGitLab(MergeRequestSchema, body, 'merge request'),
      options,
    );
  }

  /**
   * Lists the open (or all) merge requests of a source branch of the
   * project itself, newest first; merge requests from forks are left out.
   *
   * @param repository - The project.
   * @param head - Source branch, its owner (another owner is a fork: none),
   *   and the states wanted.
   * @param options - Abort signal.
   * @returns The merge requests.
   */
  async findPullRequestsByHead(
    repository: RepositoryRef,
    head: PullRequestHeadQuery,
    options?: GitHostCallOptions,
  ): Promise<PullRequest[]> {
    const branch = checkedRef(head.branch);
    if (head.owner !== undefined && head.owner.toLowerCase() !== repository.owner.toLowerCase()) {
      options?.onValidator?.(null);
      return [];
    }
    const pages = await this.list(`/projects/${projectPath(repository)}/merge_requests`, options, {
      source_branch: branch,
      state: head.state === 'all' ? 'all' : 'opened',
      order_by: 'created_at',
      sort: 'desc',
    });
    return pages
      .flatMap((page) => parseGitLab(z.array(MergeRequestSchema), page, 'merge request list'))
      .filter(
        (merge) =>
          merge.source_branch === branch &&
          (merge.source_project_id ?? merge.project_id) === merge.project_id,
      )
      .map((merge) => toPullRequest(merge, repository));
  }

  /**
   * Opens a merge request; a draft is a title prefixed with `Draft: `.
   *
   * @param repository - The project.
   * @param input - Title, source and target branches, description, draft flag.
   * @param options - Abort signal.
   * @returns The new merge request.
   * @throws GitHostError `validation` when a branch does not exist or the
   *   source branch already has an open merge request (GitLab's 409).
   */
  async createPullRequest(
    repository: RepositoryRef,
    input: NewPullRequest,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails> {
    if (input.title.trim() === '') {
      throw new GitHostError('validation', 'A merge request needs a title');
    }
    const title =
      input.draft === true && !/^draft:/i.test(input.title) ? `Draft: ${input.title}` : input.title;
    const body = await this.write(
      'POST',
      `/projects/${projectPath(repository)}/merge_requests`,
      options?.signal,
      {
        source_branch: checkedRef(input.head),
        target_branch: checkedRef(input.base),
        title,
        description: input.body,
      },
    );
    return this.details(
      repository,
      parseGitLab(MergeRequestSchema, body, 'merge request'),
      options,
    );
  }

  /**
   * Changes a merge request's title, description and draft state
   * (`PUT /projects/:id/merge_requests/:iid`). GitLab keeps the draft state
   * in the title's `Draft:` prefix: the current title is read first, so a new
   * title keeps the state unless the change says otherwise.
   *
   * @param repository - The project.
   * @param number - The merge request's `iid`.
   * @param input - What changes.
   * @param options - Abort signal.
   * @returns The merge request as it is now.
   * @throws GitHostError `validation` for an empty title; the host's errors otherwise.
   */
  async updatePullRequest(
    repository: RepositoryRef,
    number: number,
    input: PullRequestUpdate,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails> {
    if (input.title?.trim() === '') {
      throw new GitHostError('validation', 'A merge request needs a title');
    }
    let title: string | undefined;
    if (input.title !== undefined || input.draft !== undefined) {
      const current = await this.getPullRequest(repository, number, options);
      const bare = (input.title ?? current.title).replace(DRAFT_PREFIX, '');
      title = (input.draft ?? current.draft) ? `Draft: ${bare}` : bare;
    }
    const body = await this.write(
      'PUT',
      `/projects/${projectPath(repository)}/merge_requests/${String(number)}`,
      options?.signal,
      {
        ...(title === undefined ? {} : { title }),
        ...(input.body === undefined ? {} : { description: input.body }),
      },
    );
    return this.details(
      repository,
      parseGitLab(MergeRequestSchema, body, 'merge request'),
      options,
    );
  }

  /**
   * Merges a merge request (`PUT /projects/:id/merge_requests/:iid/merge`
   * with `sha`, so GitLab merges only the expected head).
   *
   * @remarks
   * GitLab merges with the project's merge method; only squashing is chosen
   * per merge. So the method is first checked against the project's
   * ({@link readMergeMethods}). Never retried after a 5xx or a lost answer.
   *
   * @param repository - The project.
   * @param number - The merge request's `iid`.
   * @param input - Method, expected head commit, optional commit message.
   * @param options - Abort signal.
   * @returns The merge (or squash) commit.
   * @throws GitHostMergeRefusal `method_not_allowed` before any write;
   *   `head_moved` (409), `not_mergeable` (405, 406, 422), `forbidden` (403).
   */
  async mergePullRequest(
    repository: RepositoryRef,
    number: number,
    input: MergePullRequestInput,
    options?: GitHostCallOptions,
  ): Promise<MergeOutcome> {
    const path = `/projects/${projectPath(repository)}/merge_requests/${checkedNumber(number)}/merge`;
    const sha = input.expectedHeadSha;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
      throw new GitHostError('validation', 'Invalid commit SHA');
    }
    const allowed = await this.readMergeMethods(repository, options);
    if (allowed !== null && !allowed.includes(input.method)) {
      throw new GitHostMergeRefusal(
        'method_not_allowed',
        `This project does not allow the ${input.method} merge method`,
      );
    }
    const squash = input.method === 'squash';
    const message = input.message ?? input.title;
    let body: unknown;
    try {
      body = await this.write('PUT', path, options?.signal, {
        sha,
        squash,
        ...(message === undefined
          ? {}
          : squash
            ? { squash_commit_message: message }
            : { merge_commit_message: message }),
      });
    } catch (error) {
      throw gitLabMergeRefusal(error);
    }
    const merged = parseGitLab(MergedMergeRequestSchema, body, 'merge');
    return { sha: (squash ? merged.squash_commit_sha : null) ?? merged.merge_commit_sha ?? null };
  }

  /**
   * Reads the merge methods the project allows: squash unless its squash
   * option is `never`, and its merge method unless the option is `always`
   * (`merge` and `rebase_merge` make a merge commit: `merge`; `ff` keeps a
   * linear history: `rebase`).
   *
   * @param repository - The project.
   * @param options - Abort signal.
   * @returns The allowed methods, in `MERGE_METHODS` order, or null when
   *   GitLab did not give the project's settings.
   */
  async readMergeMethods(
    repository: RepositoryRef,
    options?: GitHostCallOptions,
  ): Promise<MergeMethod[] | null> {
    const body = await this.read(`/projects/${projectPath(repository)}`, options?.signal);
    const project = parseGitLab(ProjectSchema, body, 'project');
    if (project.merge_method == null && project.squash_option == null) return null;
    const methods = new Set<MergeMethod>();
    if (project.squash_option !== 'never') methods.add('squash');
    if (project.squash_option !== 'always') {
      methods.add(project.merge_method === 'ff' ? 'rebase' : 'merge');
    }
    return MERGE_METHODS.filter((method) => methods.has(method));
  }

  /**
   * GitLab names commits by author name and email, never by account: the
   * author of a commit is unknown to the server.
   *
   * @returns Always null.
   */
  readCommitAuthor(): Promise<string | null> {
    return Promise.resolve(null);
  }

  /**
   * Lists the commits of a merge request, oldest first.
   *
   * @param repository - The project.
   * @param number - The merge request's `iid`.
   * @param options - Abort signal.
   * @returns The commits.
   */
  async listPullRequestCommits(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestCommit[]> {
    const pages = await this.list(
      `/projects/${projectPath(repository)}/merge_requests/${checkedNumber(number)}/commits`,
      options,
    );
    return pages
      .flatMap((page) => parseGitLab(z.array(CommitSchema), page, 'commit list'))
      .map(toPullRequestCommit)
      .reverse();
  }

  /**
   * Lists the files a merge request changes (`GET .../diffs`). GitLab gives
   * no line counts there: they are counted from each file's diff, null when
   * GitLab left the diff out (too large).
   *
   * @param repository - The project.
   * @param number - Merge request iid.
   * @param options - Abort signal.
   * @returns The files, in GitLab's order.
   */
  async listPullRequestFiles(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestFileChange[]> {
    const pages = await this.list(
      `/projects/${projectPath(repository)}/merge_requests/${checkedNumber(number)}/diffs`,
      options,
    );
    return pages
      .flatMap((page) => parseGitLab(z.array(MergeRequestDiffSchema), page, 'merge request diffs'))
      .map(toFileChange);
  }

  /**
   * Not used on GitLab: its checks belong to a merge request's head
   * pipeline, never to a commit at large ({@link GitLabGitHostProvider.listPullRequestChecks}).
   *
   * @returns Never.
   * @throws GitHostError `validation`, always.
   */
  listCheckRuns(): Promise<CheckRun[]> {
    return Promise.reject(
      new GitHostError(
        'validation',
        'GitLab checks are read per merge request, from its head pipeline',
      ),
    );
  }

  /**
   * Nothing to ask: on GitLab every status comes through the head
   * pipeline's checks.
   *
   * @param _repository - Unused.
   * @param ref - The commit.
   * @param options - Receives a null validator.
   * @returns An empty `pending` status.
   */
  getCombinedStatus(
    _repository: RepositoryRef,
    ref: string,
    options?: GitHostCallOptions,
  ): Promise<CombinedStatus> {
    options?.onValidator?.(null);
    return Promise.resolve({ sha: ref, state: 'pending', statuses: [] });
  }

  /**
   * Reads the checks of a merge request from its head pipeline only
   * (`checksSource`), on that pipeline's own commit and project.
   *
   * @remarks
   * From GitLab 17.9 (`gitLabCheckSource`): the pipeline's commit statuses,
   * the latest of each name (jobs, trigger jobs and statuses other tools
   * posted to it). Before: its jobs (retried ones left out) and its trigger
   * jobs. The commit statuses part is always empty: every status is a check
   * run here.
   *
   * @param _repository - The project of the merge request (the pipeline's
   *   own project comes with the source).
   * @param pullRequest - Its `checksSource`.
   * @param options - Signal, validators, part reader.
   * @returns The check runs and an empty status; both null without a head pipeline.
   */
  async listPullRequestChecks(
    _repository: RepositoryRef,
    pullRequest: Pick<PullRequestDetails, 'number' | 'checksSource'>,
    options?: PullRequestChecksOptions,
  ): Promise<PullRequestChecks> {
    const source = pullRequest.checksSource;
    if (source.kind !== 'pipeline') return { checkRuns: null, status: null };
    const signal = options?.signal;
    const read = async (): Promise<CheckRun[]> => {
      const project = checkedNumericId(source.projectId);
      const pipeline = checkedNumericId(source.pipelineId);
      if (gitLabCheckSource(this.version) === 'pipeline_statuses') {
        const pages = await this.listPath(
          `/projects/${project}/repository/commits/${encodeURIComponent(source.sha)}/statuses`,
          signal,
          { pipeline_id: pipeline },
        );
        return pages
          .flatMap((page) => parseGitLab(z.array(CommitStatusSchema), page, 'commit status list'))
          .filter(
            (status) =>
              status.pipeline_id === undefined ||
              status.pipeline_id === null ||
              String(status.pipeline_id) === pipeline,
          )
          .map((status) => toCheckRun(status, source.sha));
      }
      const jobs = await this.listPath(`/projects/${project}/pipelines/${pipeline}/jobs`, signal);
      const bridges = await this.listPath(
        `/projects/${project}/pipelines/${pipeline}/bridges`,
        signal,
      );
      return [...jobs, ...bridges]
        .flatMap((page) => parseGitLab(z.array(JobSchema), page, 'job list'))
        .map((job) => toCheckRun(job, source.sha));
    };
    const checkRuns =
      options?.readPart === undefined ? await read() : await options.readPart('checkRuns', read);
    options?.onCheckRunsValidator?.(null);
    options?.onStatusValidator?.(null);
    return { checkRuns, status: { sha: source.sha, state: 'pending', statuses: [] } };
  }

  /**
   * Lists the reviews of a merge request: its reviewers and approvals.
   *
   * @param repository - The project.
   * @param number - The merge request's `iid`.
   * @param options - Abort signal.
   * @returns The reviews, oldest first.
   */
  async listReviews(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<Review[]> {
    const path = `/projects/${projectPath(repository)}/merge_requests/${checkedNumber(number)}`;
    const reviewers = await this.listPath(`${path}/reviewers`, options?.signal);
    const approvals = await this.read(`${path}/approvals`, options?.signal);
    options?.onValidator?.(null);
    return toReviews(
      reviewers.flatMap((page) => parseGitLab(z.array(ReviewerSchema), page, 'reviewer list')),
      parseGitLab(ApprovalsSchema, approvals, 'approvals'),
      this.mergeRequestUrl(repository, number),
    );
  }

  /**
   * Lists the review comments of a merge request: the diff notes of its
   * unresolved discussions, oldest first.
   *
   * @param repository - The project.
   * @param number - The merge request's `iid`.
   * @param options - Abort signal.
   * @returns The review comments.
   */
  async listReviewComments(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<ReviewComment[]> {
    const pages = await this.list(
      `/projects/${projectPath(repository)}/merge_requests/${checkedNumber(number)}/discussions`,
      options,
    );
    return toReviewComments(
      pages.flatMap((page) => parseGitLab(z.array(DiscussionSchema), page, 'discussion list')),
      this.mergeRequestUrl(repository, number),
    );
  }

  /**
   * Reads the user the connection acts as (`GET /user`), with a token
   * refresh when GitLab refuses the current one.
   *
   * @param signal - Abort signal.
   * @returns The user, with `is_admin` when GitLab says so.
   */
  async currentUser(signal?: AbortSignal): Promise<z.output<typeof CurrentUserSchema>> {
    return parseGitLab(CurrentUserSchema, await this.read('/user', signal), 'user');
  }

  /**
   * Reads GitLab's version (`GET /version`).
   *
   * @param signal - Abort signal.
   * @returns The version, for example `17.9.2-ee`.
   */
  async instanceVersion(signal?: AbortSignal): Promise<string> {
    return parseGitLab(VersionSchema, await this.read('/version', signal), 'version').version;
  }

  /**
   * Maps a merge request read on its own, filling the target's commit when
   * GitLab has not computed the diff yet (a merge request just opened).
   *
   * @param repository - The project.
   * @param raw - The merge request.
   * @param options - Abort signal.
   * @returns The details.
   */
  private async details(
    repository: RepositoryRef,
    raw: z.output<typeof MergeRequestSchema>,
    options: GitHostCallOptions | undefined,
  ): Promise<PullRequestDetails> {
    const details = toPullRequestDetails(raw, repository);
    if (details.base.sha === '') {
      const target = await this.getBranch(repository, details.base.ref, {
        signal: options?.signal,
      });
      if (target !== null) details.base = { ...details.base, sha: target.sha };
    }
    return details;
  }

  /**
   * Rotates the session's push token.
   *
   * @param projectId - The project's numeric id.
   * @param previous - The token to rotate.
   * @param date - The new token's GitLab expiry date.
   * @param signal - Abort signal.
   * @returns The new token, or null when GitLab refused the rotation (a
   *   token already revoked or gone): the caller creates one instead.
   * @throws GitHostError for an outage (no fallback).
   */
  private async rotateProjectToken(
    projectId: string,
    previous: ProviderTokenRef,
    date: string,
    signal: AbortSignal | undefined,
  ): Promise<z.output<typeof ProjectAccessTokenSchema> | null> {
    if (previous.projectId !== projectId) return null;
    try {
      return parseGitLab(
        ProjectAccessTokenSchema,
        await this.write('POST', `${tokenPath(previous)}/rotate`, signal, { expires_at: date }),
        'project access token',
      );
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      if (!isRefusal(error)) throw error;
      this.logger?.info('gitlab refused to rotate a sandbox token; creating one', {
        projectId,
        tokenId: previous.tokenId,
        status: error.status,
      });
      return null;
    }
  }

  /**
   * Creates a Git token or a read-only API token whose bot is confined to the project.
   *
   * @remarks
   * GitLab's documentation describes this endpoint with personal access
   * tokens. A 401 that survives the token refresh, while the connection's
   * token still reads the user, is GitLab refusing an OAuth token here: it is
   * reported as `forbidden`, a refusal for the project (read access instead).
   *
   * @param projectId - The project's numeric id.
   * @param date - GitLab expiry date.
   * @param signal - Abort signal.
   * @param readApi - Use Reporter access with `read_api` and `read_repository`.
   * @returns The token, its id and its bot user's id.
   */
  private async createProjectToken(
    projectId: string,
    date: string,
    signal: AbortSignal | undefined,
    readApi = false,
  ): Promise<z.output<typeof ProjectAccessTokenSchema>> {
    try {
      return parseGitLab(
        ProjectAccessTokenSchema,
        await this.write('POST', `/projects/${projectId}/access_tokens`, signal, {
          name: tokenName(),
          scopes: readApi ? ['read_api', 'read_repository'] : ['write_repository'],
          access_level: readApi ? 20 : DEVELOPER_ACCESS_LEVEL,
          expires_at: date,
        }),
        'project access token',
      );
    } catch (error) {
      if (!(error instanceof GitHostError) || error.kind !== 'unauthorized') throw error;
      await this.currentUser(signal);
      throw new GitHostError(
        'forbidden',
        'GitLab refused the connection token on the project access token endpoint',
        { status: error.status },
      );
    }
  }

  /**
   * Makes a push token's bot user External and checks that it is, before
   * the token is handed out (`external_bot` confinement).
   *
   * @remarks
   * A rotated token keeps its bot, already marked: its flag is only read
   * back. If any step fails, the token is revoked, the connection is to be
   * checked again, and the request fails with `validation` (request-scoped:
   * answered with read access, nothing recorded). When that revocation is
   * not settled either (GitLab failed), the error is an
   * {@link UnsettledTokenError} naming the token, so the caller records it
   * and retries its revocation.
   *
   * @param projectId - The project's numeric id.
   * @param issued - The new token.
   * @param rotated - Whether it came from a rotation.
   * @param expiresAt - When GitLab itself stops accepting the token.
   * @param signal - Abort signal.
   * @throws GitHostError `validation` when the bot is not confirmed External,
   *   an {@link UnsettledTokenError} when its token could not be revoked.
   */
  private async confineBot(
    projectId: string,
    issued: z.output<typeof ProjectAccessTokenSchema>,
    rotated: boolean,
    expiresAt: Date,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const userPath = `/users/${issued.user_id}`;
    let external = false;
    let reason = 'the flag did not stick';
    try {
      if (!rotated) await this.write('PUT', userPath, signal, { external: true });
      const user = parseGitLab(AdminUserSchema, await this.read(userPath, signal), 'user');
      external = user.external === true;
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      reason = error.message;
    }
    if (external) return;
    const token: ProviderTokenRef = {
      kind: 'project_access_token',
      projectId,
      tokenId: String(issued.id),
    };
    const revocation: ProviderTokenRevocation = await this.revokeRepositoryCredential(token, {
      signal,
    }).catch(() => ({ deleteStatus: null, lookup: null }));
    const settled =
      sandboxTokenRevocationState({
        deleteStatus: revocation.deleteStatus,
        lookup: revocation.lookup,
        providerExpiresAt: expiresAt.toISOString(),
        now: this.now(),
      }) === 'settled';
    this.logger?.warn('gitlab bot user not confirmed external; token revoked', {
      projectId,
      tokenId: token.tokenId,
      revocationStatus: revocation.deleteStatus,
      revocationSettled: settled,
      reason,
    });
    this.onExternalNotConfirmed();
    const message = `GitLab did not confirm the push token's bot user as External: ${reason}`;
    if (!settled) throw new UnsettledTokenError(message, { ...token, expiresAt });
    throw new GitHostError('validation', message);
  }

  /**
   * Looks a token up after its revocation answered 404.
   *
   * @param token - The token.
   * @param signal - Abort signal.
   * @returns `absent`, `inactive`, `active` or `unknown`.
   */
  private async lookUpToken(
    token: ProviderTokenRef,
    signal: AbortSignal | undefined,
  ): Promise<SandboxTokenLookup> {
    try {
      await this.read(`/projects/${checkedNumericId(token.projectId)}`, signal);
    } catch {
      return 'unknown';
    }
    let body: unknown;
    try {
      body = await this.read(tokenPath(token), signal);
    } catch (error) {
      return error instanceof GitHostError && error.status === 404 ? 'absent' : 'unknown';
    }
    if (token.kind === 'deploy_token') {
      const state = DeployTokenStateSchema.safeParse(body);
      if (!state.success) return 'unknown';
      return state.data.revoked === true || state.data.expired === true ? 'inactive' : 'active';
    }
    const state = ProjectAccessTokenStateSchema.safeParse(body);
    if (!state.success) return 'unknown';
    return state.data.revoked === true || state.data.active === false ? 'inactive' : 'active';
  }

  private mergeRequestUrl(repository: RepositoryRef, number: number): string {
    return `${this.baseUrl}/${repository.owner}/${repository.name}/-/merge_requests/${number}`;
  }

  private async read(path: string, signal: AbortSignal | undefined): Promise<unknown> {
    const response = await this.call(signal, (token) =>
      this.http.request({ method: 'GET', path, token, signal }),
    );
    return response.body;
  }

  private async write(
    method: 'POST' | 'PUT',
    path: string,
    signal: AbortSignal | undefined,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await this.call(signal, (token) =>
      this.http.request({ method, path, token, signal, body }),
    );
    return response.body;
  }

  private async list(
    path: string,
    options: GitHostCallOptions | undefined,
    query: Record<string, string | number> = {},
  ): Promise<unknown[]> {
    const pages = await this.listPath(path, options?.signal, query);
    options?.onValidator?.(null);
    return pages;
  }

  /**
   * Lists projects where the connection's OAuth user has repository read access.
   * @param signal - Aborts the listing.
   * @returns The bounded list of project paths.
   */
  async listRepositories(signal: AbortSignal): Promise<SourceControlRepositoryInventory> {
    const repositories: string[] = [];
    const query = { membership: 'true', min_access_level: 20, per_page: PAGE_SIZE, order_by: 'id' };
    for (let page = 1; page <= MAX_PROJECT_INVENTORY_PAGES; page += 1) {
      const response = await this.call(signal, (token) =>
        this.http.request({
          method: 'GET',
          path: '/projects',
          query: { ...query, page },
          token,
          signal,
        }),
      );
      const projects = parseGitLab(ProjectInventorySchema, response.body, 'project inventory');
      repositories.push(...projects.map((project) => project.path_with_namespace));
      if (response.nextUrl === null) return { repositories, truncated: false };
    }
    return { repositories, truncated: true };
  }

  private listPath(
    path: string,
    signal: AbortSignal | undefined,
    query: Record<string, string | number> = {},
  ): Promise<unknown[]> {
    return this.call(signal, (token) =>
      this.http.requestAllPages({
        method: 'GET',
        path,
        query: { ...query, per_page: PAGE_SIZE },
        token,
        signal,
      }),
    );
  }

  /**
   * Runs a call with the connection's access token, and once more with a
   * renewed one when GitLab answers 401 (revoked or expired early). A 401
   * means GitLab applied nothing, so repeating a write is safe.
   *
   * @param signal - Abort signal.
   * @param run - The call, given the access token.
   * @returns What `run` returns.
   */
  private async call<T>(
    signal: AbortSignal | undefined,
    run: (token: string) => Promise<T>,
  ): Promise<T> {
    const token = await this.tokens.accessToken(signal);
    try {
      return await run(token);
    } catch (error) {
      if (!(error instanceof GitHostError) || error.kind !== 'unauthorized') throw error;
    }
    return run(await this.tokens.renew(token, signal));
  }
}

/**
 * Tells whether a failure is GitLab declining the request (a 4xx other than
 * a rate limit) rather than an outage.
 *
 * @param error - The failure.
 * @returns True for `forbidden`, `not_found`, `validation` and `unauthorized`.
 */
/**
 * Reads a refused merge as a {@link GitHostMergeRefusal}.
 *
 * @param error - What the merge call threw.
 * @returns The refusal for a 403, 405, 406, 409 or 422 answer; any other error as it is.
 */
function gitLabMergeRefusal(error: unknown): unknown {
  if (!(error instanceof GitHostError)) return error;
  switch (error.status) {
    case 409:
      return new GitHostMergeRefusal('head_moved', error.message, 409);
    case 405:
    case 406:
    case 422:
      return new GitHostMergeRefusal('not_mergeable', error.message, error.status);
    case 403:
      return new GitHostMergeRefusal('forbidden', error.message, 403);
    default:
      return error;
  }
}

function isRefusal(error: GitHostError): boolean {
  return (
    error.kind === 'forbidden' ||
    error.kind === 'not_found' ||
    error.kind === 'validation' ||
    error.kind === 'unauthorized'
  );
}

/**
 * Names a sandbox token on GitLab, where Maintainers see it.
 *
 * @returns `<slug>-sandbox-<8 hex>`.
 */
function tokenName(): string {
  return `${APP_SLUG}-sandbox-${randomBytes(4).toString('hex')}`;
}

/**
 * Builds the API path of a sandbox token.
 *
 * @param token - The token.
 * @returns `/projects/<id>/deploy_tokens/<id>` or `/projects/<id>/access_tokens/<id>`.
 * @throws GitHostError `validation` when an id is not numeric.
 */
function tokenPath(token: ProviderTokenRef): string {
  const kind = token.kind === 'deploy_token' ? 'deploy_tokens' : 'access_tokens';
  return `/projects/${checkedNumericId(token.projectId)}/${kind}/${checkedNumericId(token.tokenId)}`;
}

/**
 * Validates a project reference and encodes it as GitLab's `:id`.
 *
 * @param repository - Namespace path and project path.
 * @returns The URL-encoded full path (`group%2Fsub%2Fproject`).
 * @throws GitHostError `validation` for a path GitLab cannot have.
 */
function projectPath(repository: RepositoryRef): string {
  if (repository.id !== undefined && /^\d+$/.test(repository.id)) return repository.id;
  const segments = [...repository.owner.split('/'), repository.name];
  const valid =
    segments.length >= 2 &&
    segments.length <= MAX_GROUP_DEPTH + 1 &&
    segments.every((segment) => /^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/.test(segment));
  if (!valid) throw new GitHostError('validation', 'Invalid GitLab project path');
  return encodeURIComponent(segments.join('/'));
}

/**
 * Validates a numeric id before it is put in a URL.
 *
 * @param id - The id, as text.
 * @returns The id.
 * @throws GitHostError `validation` when it is not a number.
 */
function checkedNumericId(id: string): string {
  if (!/^\d{1,20}$/.test(id)) throw new GitHostError('validation', 'Invalid GitLab id');
  return id;
}

/**
 * Validates a merge request `iid`.
 *
 * @param number - Number to check.
 * @returns The number.
 * @throws GitHostError `validation` when it is not a positive integer.
 */
function checkedNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new GitHostError('validation', 'Invalid merge request number');
  }
  return number;
}

/**
 * Validates a branch name.
 *
 * @param ref - Ref to check.
 * @returns The ref.
 * @throws GitHostError `validation` when it is empty, too long, `.` or `..`,
 *   or contains whitespace or a control character.
 */
function checkedRef(ref: string): string {
  let valid = ref !== '' && ref.length <= 255 && ref !== '.' && ref !== '..' && !/\s/.test(ref);
  for (let index = 0; valid && index < ref.length; index += 1) {
    const code = ref.charCodeAt(index);
    valid = code >= 0x20 && code !== 0x7f;
  }
  if (!valid) throw new GitHostError('validation', 'Invalid git ref');
  return ref;
}
