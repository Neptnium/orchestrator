import type { KeyObject } from 'node:crypto';
import { MERGE_METHODS, type MergeMethod } from '@app/protocol';
import { z } from 'zod';
import {
  type Branch,
  type CheckRun,
  type CombinedStatus,
  type GitHostCallOptions,
  GitHostError,
  GitHostPartialUpdate,
  GitHostMergeRefusal,
  type GitHostProvider,
  type MergeOutcome,
  type MergePullRequestInput,
  type MergeRefusalReason,
  type NewPullRequest,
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
  type RepositoryPermissions,
  type RepositoryRef,
  type Review,
  type ReviewComment,
  type PullRequestFileChange,
} from '../git-host/git-host-provider.js';
import type { IssueTrackerProvider } from '../issue-trackers/issue-tracker-provider.js';
import { githubIssues } from './github-issues.js';
import {
  type GitHubAuth,
  GitHubHttp,
  type GitHubHttpOptions,
  type GitHubLogger,
} from './github-http.js';
import { GITHUB_FULL_MEDIA_TYPE } from './github-rendered-markdown.js';
import { GitHubInstallationTokens, type GitHubPermissions } from './github-installation-tokens.js';
import {
  CheckRunsPageSchema,
  CombinedStatusSchema,
  CommitSchema,
  GitRefSchema,
  parseGitHub,
  PullRequestDetailsSchema,
  PullRequestSchema,
  RepositorySchema,
  ReviewCommentSchema,
  ReviewSchema,
  toCheckRuns,
  toCombinedStatus,
  toPullRequest,
  toPullRequestCommit,
  toPullRequestDetails,
  toRepository,
  toReview,
  toReviewComment,
} from './github-schemas.js';

/** One entry of `GET /pulls/{number}/files`. */
const PullRequestFileSchema = z.object({
  filename: z.string().min(1),
  previous_filename: z.string().min(1).optional(),
  status: z.string(),
  additions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional(),
});

/** GitHub's file statuses on the four the protocol shows. */
const FILE_STATUSES: Readonly<Record<string, PullRequestFileChange['status']>> = {
  added: 'added',
  copied: 'added',
  removed: 'removed',
  renamed: 'renamed',
};

const ReviewProtectionSchema = z.object({
  enforce_admins: z.object({ enabled: z.literal(true) }),
  required_pull_request_reviews: z.object({
    required_approving_review_count: z.number().int().positive(),
    dismiss_stale_reviews: z.literal(true),
    bypass_pull_request_allowances: z
      .object({
        users: z.array(z.unknown()).max(0),
        teams: z.array(z.unknown()).max(0),
        apps: z.array(z.unknown()).max(0),
      })
      .optional(),
  }),
});

/**
 * Username git presents with an installation access token over HTTPS. GitHub
 * only looks at the password; this is the name its documentation uses.
 */
export const GITHUB_TOKEN_USERNAME = 'x-access-token';

/** Items asked per page: GitHub's maximum. */
const PAGE_SIZE = 100;

/*
 * The token each kind of call is made with: the single permission that call
 * needs, read-only unless it writes. A permission the App was not granted
 * then only fails the calls that need it.
 */
const READ_REPOSITORY: GitHubPermissions = { metadata: 'read' };
const READ_CONTENTS: GitHubPermissions = { contents: 'read' };
const READ_PULL_REQUESTS: GitHubPermissions = { pull_requests: 'read' };
const WRITE_PULL_REQUESTS: GitHubPermissions = { pull_requests: 'write' };
const READ_CHECKS: GitHubPermissions = { checks: 'read' };
const READ_STATUSES: GitHubPermissions = { statuses: 'read' };
/**
 * A merge writes the base branch (`contents`) and closes the pull request
 * (`pull_requests`). A pull request that changes `.github/workflows/*` also
 * needs `workflows`, asked only after GitHub refused the merge for it, so an
 * App without that permission still merges every other pull request.
 */
const MERGE: GitHubPermissions = { contents: 'write', pull_requests: 'write' };
const MERGE_WORKFLOWS: GitHubPermissions = { ...MERGE, workflows: 'write' };

/** What `PUT /repos/{owner}/{repo}/pulls/{number}/merge` answers. */
const MergeAnswerSchema = z.object({ sha: z.string().nullish(), merged: z.boolean().optional() });

/** The merge settings of `GET /repos/{owner}/{repo}`, present for a token that can push. */
const MergeSettingsSchema = z.object({
  allow_squash_merge: z.boolean().optional(),
  allow_merge_commit: z.boolean().optional(),
  allow_rebase_merge: z.boolean().optional(),
});

/** What `GET /repos/{owner}/{repo}/commits/{sha}` says of a commit's author. */
const CommitAuthorSchema = z.object({ author: z.object({ login: z.string() }).nullish() });

/** GitHub's name of each merge method. */
const GITHUB_MERGE_METHODS: Readonly<Record<MergeMethod, string>> = {
  squash: 'squash',
  merge: 'merge',
  rebase: 'rebase',
};

/** Host-neutral permission names and GitHub's. */
const PERMISSION_NAMES = {
  contents: 'contents',
  pullRequests: 'pull_requests',
  checks: 'checks',
  statuses: 'statuses',
  actions: 'actions',
  workflows: 'workflows',
} as const satisfies Record<keyof RepositoryPermissions, keyof GitHubPermissions>;

/** Settings of a {@link GitHubGitHostProvider}. */
export interface GitHubGitHostProviderOptions {
  /** App id (or client id). */
  appId: string;
  /** The App's private key. */
  privateKey: KeyObject;
  /** Base URL of the REST API, without a trailing slash. */
  apiUrl: string;
  /**
   * Host of the repositories' URLs (`https://HOST/owner/name`), with its
   * port when it has one; for github.com, `github.com`. Only URLs on this
   * host designate a repository of this provider ({@link GitHubGitHostProvider.repositoryOf}).
   */
  host: string;
  /** `User-Agent` header of every call. */
  userAgent: string;
  /** Logger. Never receives a token, a key or a response body. */
  logger?: GitHubLogger;
  /** Removes known secrets from host-provided text put in error messages. */
  redact?: (text: string) => string;
  /** Called with every token GitHub issues, before anything else can see it. */
  registerSecret?: (token: string, expiresAt: Date) => void;
  /** How long before expiry a cached token stops being used. Default 5 minutes. */
  tokenRenewalMarginMs?: number;
  /** Transport limits (timeout, retries, cache size, pages) and its `sleep` seam. */
  http?: Pick<
    GitHubHttpOptions,
    'timeoutMs' | 'maxRetries' | 'maxRetryWaitMs' | 'responseCacheChars' | 'maxPages' | 'sleep'
  >;
  /** Clock, milliseconds since the epoch (tests replace it). */
  now?: () => number;
}

/**
 * {@link GitHostProvider} for GitHub (github.com or GitHub Enterprise
 * Server), authenticated as a GitHub App.
 *
 * @remarks
 * Every call uses an installation access token limited to the repository it
 * is about and to the one permission it needs; see
 * {@link GitHubInstallationTokens}. The App's private key only signs the
 * short-lived JWTs that obtain those tokens. When GitHub rejects a cached
 * token (revoked, or expired early), or when the repository's name now
 * designates another repository, the call is repeated once with a new one.
 * Transport behaviour (timeouts, conditional requests, rate limits, retries)
 * is {@link GitHubHttp}'s.
 */
export class GitHubGitHostProvider implements GitHostProvider {
  readonly name = 'github';
  readonly configured = true;

  private readonly http: GitHubHttp;
  private readonly tokens: GitHubInstallationTokens;
  private readonly host: string;
  private readonly apiUrl: string;

  /**
   * Creates the provider. No network call is made until an operation runs.
   *
   * @param options - App identity, API location and hooks into the server's redaction.
   */
  constructor(options: GitHubGitHostProviderOptions) {
    this.host = options.host.toLowerCase();
    this.apiUrl = options.apiUrl;
    this.http = new GitHubHttp({
      ...options.http,
      apiUrl: options.apiUrl,
      userAgent: options.userAgent,
      logger: options.logger,
      redact: options.redact,
      now: options.now,
    });
    this.tokens = new GitHubInstallationTokens({
      appId: options.appId,
      privateKey: options.privateKey,
      http: this.http,
      logger: options.logger,
      registerSecret: options.registerSecret,
      renewalMarginMs: options.tokenRenewalMarginMs,
      now: options.now,
    });
  }

  /**
   * Names the repository a clone URL designates on this GitHub.
   *
   * @remarks
   * `https://<host>/<owner>/<name>`, with or without `.git` and a trailing
   * slash, where `<host>` is the configured host and nothing else: no
   * subdomain, no other port. The comparison ignores case, as GitHub does.
   *
   * @param repoUrl - Repository URL of a session or a project.
   * @returns Owner and name, or null when the URL is not a repository of
   *   this host.
   */
  repositoryOf(repoUrl: string): RepositoryRef | null {
    const url = URL.parse(repoUrl);
    if (url?.protocol !== 'https:' || url.host.toLowerCase() !== this.host) return null;
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      return null;
    }
    const [owner, name, ...rest] = url.pathname
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .split('/')
      .slice(1);
    if (owner === undefined || name === undefined || rest.length > 0) return null;
    return isRepositoryName(owner) && isRepositoryName(name) ? { owner, name } : null;
  }

  /**
   * Issues an installation access token for one repository.
   *
   * @remarks
   * A cached token is returned only after GitHub confirmed that the name
   * still designates the repository the token is bound to (one request, a
   * free 304 when nothing changed). An `exclusive` request never reads or
   * fills the cache: its token is new and nobody else receives it.
   *
   * @param request - Repository, permissions, cache bypass, exclusivity.
   * @returns The credential; git uses it as an HTTPS password.
   * @throws GitHostError `validation` for an invalid repository name or no
   *   permission; `forbidden` when the installation lacks a permission;
   *   `not_found` when the App is not installed on the repository.
   */
  async issueRepositoryCredential(
    request: RepositoryCredentialRequest,
  ): Promise<RepositoryCredential> {
    const repository = {
      ...checkedRepository(request.repository),
      ...(request.repository.id === undefined ? {} : { id: request.repository.id }),
    };
    const permissions: { -readonly [K in keyof GitHubPermissions]: GitHubPermissions[K] } = {};
    const granted: RepositoryPermissions = {};
    for (const name of Object.keys(PERMISSION_NAMES) as (keyof RepositoryPermissions)[]) {
      const level = request.permissions[name];
      if (level === undefined) continue;
      permissions[PERMISSION_NAMES[name]] = level;
      Object.assign(granted, { [name]: level });
    }
    const token = await this.tokens.get(repository, permissions, {
      fresh: request.fresh,
      exclusive: request.exclusive,
      signal: request.signal,
      // This token leaves the server: it must be the one of the repository
      // the name designates now, not of one that had the name before.
      verifyRepository: true,
      authorizeRepository: request.authorizeRepository,
    });
    if (
      request.repository.id !== undefined &&
      String(token.repositoryId) !== request.repository.id
    ) {
      throw new GitHostError(
        'not_configured',
        'The resolved repository changed before credential issuance',
      );
    }
    return {
      username: GITHUB_TOKEN_USERNAME,
      token: token.token,
      expiresAt: token.expiresAt,
      repository: token.repository,
      permissions: granted,
      ...(request.exclusive === true ? { githubInstallationApiUrl: this.apiUrl } : {}),
    };
  }

  /**
   * Reads a repository.
   *
   * @param repository - The repository.
   * @param options - Abort signal.
   * @returns The repository.
   */
  async getRepository(
    repository: RepositoryRef,
    options?: GitHostCallOptions,
  ): Promise<Repository> {
    const body = await this.read(repository, READ_REPOSITORY, '', {}, options);
    return toRepository(parseGitHub(RepositorySchema, body, 'repository'));
  }

  /**
   * Reads a branch (`GET /repos/{owner}/{repo}/git/ref/heads/{branch}`).
   *
   * @remarks
   * GitHub answers 404 for a branch that does not exist and for a
   * repository the token cannot see. Only the first is "no such branch":
   * a 404 of the ref request itself, once a stale token is ruled out (the
   * check every call of this class makes). A 404 met while obtaining the
   * token (the App is not installed) is reported as `not_found`. An empty
   * repository (409) has no branch at all.
   *
   * @param repository - The repository.
   * @param branch - Branch name.
   * @param options - Abort signal.
   * @returns The branch and its head commit, or null when it does not exist.
   * @throws GitHostError `validation` for an invalid branch name.
   */
  async getBranch(
    repository: RepositoryRef,
    branch: string,
    options?: GitHostCallOptions,
  ): Promise<Branch | null> {
    const name = checkedRef(branch);
    const ref = name.split('/').map(encodeURIComponent).join('/');
    let refFailure: unknown = null;
    let body: unknown;
    try {
      const response = await this.call(repository, READ_CONTENTS, options, async (auth, path) => {
        try {
          return await this.http.request({
            method: 'GET',
            path: `${path}/git/ref/heads/${ref}`,
            auth,
            signal: options?.signal,
          });
        } catch (error) {
          refFailure = error;
          throw error;
        }
      });
      body = response.body;
    } catch (error) {
      const absent =
        error === refFailure &&
        error instanceof GitHostError &&
        (error.kind === 'not_found' || (error.kind === 'validation' && error.status === 409));
      if (absent) return null;
      throw error;
    }
    const found = parseGitHub(GitRefSchema, body, 'git ref');
    // Only this very ref: an answer about another one is not this branch.
    return found.ref === `refs/heads/${name}` ? { name, sha: found.object.sha } : null;
  }

  /**
   * Reads one pull request, with its mergeability.
   *
   * @param repository - The repository.
   * @param number - Pull request number.
   * @param options - Abort signal.
   * @returns The pull request.
   */
  async getPullRequest(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails> {
    const path = `/pulls/${checkedNumber(number)}`;
    const body = await this.read(repository, READ_PULL_REQUESTS, path, {}, options);
    // `body_html` is in the answer only when the read asked for the rendering.
    return toPullRequestDetails(parseGitHub(PullRequestDetailsSchema, body, 'pull request'));
  }

  /**
   * Lists the pull requests of a head branch, newest first.
   *
   * @param repository - The repository.
   * @param head - Head branch, its owner, and the states wanted.
   * @param options - Abort signal.
   * @returns The pull requests; empty when there is none.
   */
  async findPullRequestsByHead(
    repository: RepositoryRef,
    head: PullRequestHeadQuery,
    options?: GitHostCallOptions,
  ): Promise<PullRequest[]> {
    const branch = checkedRef(head.branch);
    const owner = head.owner ?? repository.owner;
    const query = {
      head: `${owner}:${branch}`,
      state: head.state ?? 'open',
      sort: 'created',
      direction: 'desc',
    };
    const pages = await this.list(repository, READ_PULL_REQUESTS, '/pulls', query, options);
    return (
      pages
        .flatMap((page) => parseGitHub(z.array(PullRequestSchema), page, 'pull request list'))
        .map(toPullRequest)
        // GitHub ignores a `head` filter it cannot parse and lists everything.
        .filter(
          (pull) =>
            pull.head.ref === branch &&
            (pull.head.repository === null ||
              pull.head.repository.owner.toLowerCase() === owner.toLowerCase()),
        )
    );
  }

  /**
   * Opens a pull request.
   *
   * @param repository - The repository.
   * @param input - Title, head and base branches, description, draft flag.
   * @param options - Abort signal.
   * @returns The new pull request. Its mergeability is not computed yet.
   * @throws GitHostError `validation` when a branch does not exist or the
   *   head branch already has an open pull request for this base.
   */
  async createPullRequest(
    repository: RepositoryRef,
    input: NewPullRequest,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails> {
    if (input.title.trim() === '') {
      throw new GitHostError('validation', 'A pull request needs a title');
    }
    const body = {
      title: input.title,
      head: checkedRef(input.head),
      base: checkedRef(input.base),
      body: input.body,
      draft: input.draft,
    };
    const answer = await this.call(repository, WRITE_PULL_REQUESTS, options, (auth, path) =>
      this.http.request({
        method: 'POST',
        path: `${path}/pulls`,
        body,
        auth,
        signal: options?.signal,
      }),
    );
    return toPullRequestDetails(parseGitHub(PullRequestDetailsSchema, answer.body, 'pull request'));
  }

  /**
   * Changes a pull request's title and description
   * (`PATCH /repos/{owner}/{repo}/pulls/{number}`) and its draft state
   * (GraphQL `convertPullRequestToDraft` / `markPullRequestReadyForReview`:
   * the REST API cannot), with the installation's write access to pull
   * requests.
   *
   * @remarks
   * The draft state changes only on a host whose GraphQL endpoint sits next
   * to its REST one (github.com, GHE.com); GitHub Enterprise Server answers
   * `validation` with a message saying to change it on GitHub.
   *
   * @param repository - The repository.
   * @param number - Pull request number.
   * @param input - What changes.
   * @param options - Abort signal.
   * @returns The pull request as it is now.
   * @throws GitHostError `validation` for an empty title or a draft change
   *   this host does not take; the host's errors otherwise.
   */
  async updatePullRequest(
    repository: RepositoryRef,
    number: number,
    input: PullRequestUpdate,
    options?: GitHostCallOptions,
  ): Promise<PullRequestDetails> {
    if (input.title?.trim() === '') {
      throw new GitHostError('validation', 'A pull request needs a title');
    }
    // Whether the draft state can change here, before anything is written.
    const draftOnGraphql = new URL(this.apiUrl).pathname.replace(/\/+$/, '') === '';
    let pull: PullRequestDetails | null = null;
    if (input.draft !== undefined && !draftOnGraphql) {
      pull = await this.getPullRequest(repository, number, options);
      if (pull.draft !== input.draft) {
        throw new GitHostError(
          'validation',
          'This GitHub host does not let the app change the draft state: change it on GitHub',
        );
      }
    }
    const writesText = input.title !== undefined || input.body !== undefined;
    if (writesText) {
      const answer = await this.call(repository, WRITE_PULL_REQUESTS, options, (auth, path) =>
        this.http.request({
          method: 'PATCH',
          path: `${path}/pulls/${String(number)}`,
          body: { title: input.title, body: input.body },
          auth,
          signal: options?.signal,
        }),
      );
      pull = toPullRequestDetails(
        parseGitHub(PullRequestDetailsSchema, answer.body, 'pull request'),
      );
    }
    if (input.draft === undefined) return pull ?? this.getPullRequest(repository, number, options);
    const current = pull ?? (await this.getPullRequest(repository, number, options));
    if (current.draft === input.draft) return current;
    const checked = checkedRepository(repository);
    const changeDraft = () =>
      this.call(repository, WRITE_PULL_REQUESTS, options, async (auth) => {
        const found = await this.graphql(
          auth,
          'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } } }',
          { owner: checked.owner, name: checked.name, number },
          options?.signal,
        );
        const id = (found as { repository?: { pullRequest?: { id?: unknown } | null } | null })
          .repository?.pullRequest?.id;
        if (typeof id !== 'string') throw new GitHostError('not_found', 'Pull request not found');
        const mutation = input.draft
          ? 'convertPullRequestToDraft'
          : 'markPullRequestReadyForReview';
        await this.graphql(
          auth,
          `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { id } } }`,
          { id },
          options?.signal,
        );
      });
    try {
      await changeDraft();
    } catch (error) {
      // The text is already written: say so instead of "nothing changed".
      if (writesText && error instanceof GitHostError) throw new GitHostPartialUpdate(error);
      throw error;
    }
    return this.getPullRequest(repository, number, options);
  }

  /**
   * One GraphQL call (`POST /graphql`).
   *
   * @param auth - The installation token.
   * @param query - The query or mutation.
   * @param variables - Its variables.
   * @param signal - Aborts the call.
   * @returns The answer's `data`.
   * @throws GitHostError `validation` when GitHub answers errors.
   */
  private async graphql(
    auth: GitHubAuth,
    query: string,
    variables: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const answer = await this.http.request({
      method: 'POST',
      path: '/graphql',
      body: { query, variables },
      auth,
      signal,
    });
    const body = answer.body as { data?: unknown; errors?: { message?: unknown }[] } | null;
    const error = body?.errors?.[0];
    if (error !== undefined) {
      throw new GitHostError(
        'validation',
        typeof error.message === 'string' ? error.message : 'GitHub refused the change',
      );
    }
    return body?.data ?? {};
  }

  /**
   * Merges a pull request (`PUT /repos/{owner}/{repo}/pulls/{number}/merge`
   * with `sha`, so GitHub merges only the expected head).
   *
   * @remarks
   * Never retried after a 5xx or a lost answer: the merge may have happened.
   * Retried once with `workflows: write` when GitHub refused it because the
   * pull request changes a workflow file and the token could not.
   *
   * @param repository - The repository.
   * @param number - Pull request number.
   * @param input - Method, expected head commit, optional commit title and message.
   * @param options - Abort signal.
   * @returns The merge commit.
   * @throws GitHostMergeRefusal `head_moved` (409), `not_mergeable` (405,
   *   422), `method_not_allowed` (405 naming the method), `forbidden` (403,
   *   or a workflow file without `workflows` permission).
   */
  async mergePullRequest(
    repository: RepositoryRef,
    number: number,
    input: MergePullRequestInput,
    options?: GitHostCallOptions,
  ): Promise<MergeOutcome> {
    const path = `/pulls/${checkedNumber(number)}/merge`;
    const body = {
      sha: checkedSha(input.expectedHeadSha),
      merge_method: GITHUB_MERGE_METHODS[input.method],
      ...(input.title === undefined ? {} : { commit_title: input.title }),
      ...(input.message === undefined ? {} : { commit_message: input.message }),
    };
    // Only the merge call's own answer is a refusal: a token GitHub would
    // not issue is reported as it is.
    const merge = async (permissions: GitHubPermissions): Promise<unknown> => {
      let mergeFailure: unknown = null;
      try {
        const answer = await this.call(repository, permissions, options, async (auth, root) => {
          try {
            return await this.http.request({
              method: 'PUT',
              path: `${root}${path}`,
              body,
              auth,
              signal: options?.signal,
              retryTransient: false,
            });
          } catch (error) {
            mergeFailure = error;
            throw error;
          }
        });
        return answer.body;
      } catch (error) {
        throw error === mergeFailure ? gitHubMergeRefusal(error) : error;
      }
    };
    let answer: unknown;
    try {
      answer = await merge(MERGE);
    } catch (error) {
      if (!(error instanceof GitHostMergeRefusal) || !mentionsWorkflow(error.message)) throw error;
      try {
        answer = await merge(MERGE_WORKFLOWS);
      } catch (retried) {
        if (retried instanceof GitHostMergeRefusal || !(retried instanceof GitHostError)) {
          throw retried;
        }
        // GitHub would not issue the token: the App lacks `workflows: write`.
        throw new GitHostMergeRefusal(
          'forbidden',
          'This pull request changes a workflow file; the GitHub App needs the "Workflows: write" permission to merge it',
          retried.status,
        );
      }
    }
    const merged = parseGitHub(MergeAnswerSchema, answer, 'merge');
    return { sha: merged.sha ?? null };
  }

  /**
   * Reads the merge methods the repository allows (`allow_squash_merge`,
   * `allow_merge_commit`, `allow_rebase_merge` of `GET /repos/{owner}/{repo}`).
   *
   * @remarks
   * GitHub returns these fields only to a token that can push, so the read
   * uses the merge token's permissions. Without them (the App lacks
   * `contents: write`, or GitHub left them out) the answer is null.
   *
   * @param repository - The repository.
   * @param options - Abort signal.
   * @returns The allowed methods, in `MERGE_METHODS` order, or null.
   */
  async readMergeMethods(
    repository: RepositoryRef,
    options?: GitHostCallOptions,
  ): Promise<MergeMethod[] | null> {
    let body: unknown;
    try {
      body = await this.read(repository, MERGE, '', {}, options);
    } catch (error) {
      if (error instanceof GitHostError && error.kind === 'forbidden') return null;
      throw error;
    }
    const settings = parseGitHub(MergeSettingsSchema, body, 'repository');
    const allowed: Record<MergeMethod, boolean | undefined> = {
      squash: settings.allow_squash_merge,
      merge: settings.allow_merge_commit,
      rebase: settings.allow_rebase_merge,
    };
    if (MERGE_METHODS.every((method) => allowed[method] === undefined)) return null;
    return MERGE_METHODS.filter((method) => allowed[method] === true);
  }

  /**
   * Reads the login of a commit's author (`GET /repos/{owner}/{repo}/commits/{sha}`).
   *
   * @param repository - The repository.
   * @param sha - The commit.
   * @param options - Abort signal.
   * @returns The login, or null when GitHub links no account to the commit's author.
   * @throws GitHostError `validation` for an invalid SHA; `not_found` for an unknown commit.
   */
  async readCommitAuthor(
    repository: RepositoryRef,
    sha: string,
    options?: GitHostCallOptions,
  ): Promise<string | null> {
    const body = await this.read(
      repository,
      READ_CONTENTS,
      `/commits/${checkedSha(sha)}`,
      {},
      options,
    );
    return parseGitHub(CommitAuthorSchema, body, 'commit').author?.login ?? null;
  }

  /**
   * Lists the commits of a pull request, oldest first.
   *
   * @param repository - The repository.
   * @param number - Pull request number.
   * @param options - Abort signal.
   * @returns The commits (GitHub lists at most 250).
   */
  async listPullRequestCommits(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestCommit[]> {
    const path = `/pulls/${checkedNumber(number)}/commits`;
    const pages = await this.list(repository, READ_PULL_REQUESTS, path, {}, options);
    return pages
      .flatMap((page) => parseGitHub(z.array(CommitSchema), page, 'commit list'))
      .map(toPullRequestCommit);
  }

  /**
   * Lists the files a pull request changes (GitHub lists at most 3000).
   *
   * @param repository - The repository.
   * @param number - Pull request number.
   * @param options - Abort signal.
   * @returns The files, in GitHub's order.
   */
  async listPullRequestFiles(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<PullRequestFileChange[]> {
    const path = `/pulls/${checkedNumber(number)}/files`;
    const pages = await this.list(repository, READ_PULL_REQUESTS, path, {}, options);
    return pages
      .flatMap((page) => parseGitHub(z.array(PullRequestFileSchema), page, 'pull request files'))
      .map((file) => ({
        path: file.filename,
        previousPath: file.previous_filename ?? null,
        status: FILE_STATUSES[file.status] ?? 'modified',
        additions: file.additions ?? null,
        deletions: file.deletions ?? null,
      }));
  }

  /**
   * Lists the latest check run of each name on a ref.
   *
   * @param repository - The repository.
   * @param ref - Commit id, branch or tag.
   * @param options - Abort signal.
   * @returns The check runs.
   */
  async listCheckRuns(
    repository: RepositoryRef,
    ref: string,
    options?: GitHostCallOptions,
  ): Promise<CheckRun[]> {
    const path = `/commits/${encodeURIComponent(checkedRef(ref))}/check-runs`;
    const pages = await this.list(repository, READ_CHECKS, path, { filter: 'latest' }, options);
    return pages.flatMap((page) =>
      toCheckRuns(parseGitHub(CheckRunsPageSchema, page, 'check run list')),
    );
  }

  /**
   * Reads the combined commit status of a ref.
   *
   * @param repository - The repository.
   * @param ref - Commit id, branch or tag.
   * @param options - Abort signal.
   * @returns The combined status with the latest status of each context.
   */
  async getCombinedStatus(
    repository: RepositoryRef,
    ref: string,
    options?: GitHostCallOptions,
  ): Promise<CombinedStatus> {
    const path = `/commits/${encodeURIComponent(checkedRef(ref))}/status`;
    const pages = await this.list(repository, READ_STATUSES, path, {}, options);
    return toCombinedStatus(
      pages.map((page) => parseGitHub(CombinedStatusSchema, page, 'combined status')),
    );
  }

  /**
   * Reads the checks of a pull request: the check runs and the combined
   * status of its head commit (`checksSource` of kind `commit`), one after
   * the other, as the sync always did.
   *
   * @param repository - The repository.
   * @param pullRequest - The pull request just read, with its checks source.
   * @param options - Abort signal, validators, and the part reader that
   *   leaves out a part the App may not read.
   * @returns The check runs and the status; both null for a source of kind
   *   `none`.
   */
  async listPullRequestChecks(
    repository: RepositoryRef,
    pullRequest: Pick<PullRequestDetails, 'number' | 'checksSource'>,
    options: PullRequestChecksOptions = {},
  ): Promise<PullRequestChecks> {
    const source = pullRequest.checksSource;
    if (source.kind !== 'commit') return { checkRuns: null, status: null };
    const readPart =
      options.readPart ??
      (<T>(_part: 'checkRuns' | 'statuses', read: () => Promise<T>): Promise<T | null> => read());
    const checkRuns = await readPart('checkRuns', () =>
      this.listCheckRuns(repository, source.sha, {
        signal: options.signal,
        onValidator: options.onCheckRunsValidator,
      }),
    );
    const status = await readPart('statuses', () =>
      this.getCombinedStatus(repository, source.sha, {
        signal: options.signal,
        onValidator: options.onStatusValidator,
      }),
    );
    return { checkRuns, status };
  }

  /**
   * Lists the reviews of a pull request, oldest first.
   *
   * @param repository - The repository.
   * @param number - Pull request number.
   * @param options - Abort signal.
   * @returns The reviews.
   */
  async listReviews(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<Review[]> {
    const path = `/pulls/${checkedNumber(number)}/reviews`;
    const pages = await this.list(repository, READ_PULL_REQUESTS, path, {}, options);
    return pages
      .flatMap((page) => parseGitHub(z.array(ReviewSchema), page, 'review list'))
      .map(toReview);
  }

  /**
   * Lists the review comments of a pull request, oldest first.
   *
   * @param repository - The repository.
   * @param number - Pull request number.
   * @param options - Abort signal.
   * @returns The review comments.
   */
  async listReviewComments(
    repository: RepositoryRef,
    number: number,
    options?: GitHostCallOptions,
  ): Promise<ReviewComment[]> {
    const path = `/pulls/${checkedNumber(number)}/comments`;
    const query = { sort: 'created', direction: 'asc' };
    const pages = await this.list(repository, READ_PULL_REQUESTS, path, query, options);
    return pages
      .flatMap((page) => parseGitHub(z.array(ReviewCommentSchema), page, 'review comment list'))
      .map(toReviewComment);
  }

  /**
   * Builds issue operations using tokens confined to the same repository as Git operations.
   *
   * @param repository - Repository selected by the source control connection.
   * @returns The repository's issue tracker.
   */
  issueTracker(repository: RepositoryRef): IssueTrackerProvider {
    return githubIssues(repository, (permissions, { search, ...request }) =>
      this.call(
        repository,
        permissions,
        { signal: request.signal },
        async (auth, repositoryPath) => {
          const response = await this.http.request({
            ...request,
            path: search === true ? request.path : `${repositoryPath}${request.path}`,
            auth,
          });
          return response.body;
        },
      ),
    );
  }

  /**
   * Verifies classic branch protection using repository Administration read access.
   * @param repository - Canonical repository.
   * @param branch - The worker pull request's base branch.
   * @param options - Host call deadline.
   * @returns True for current-head review requirements without bypass.
   */
  async requiresPullRequestReview(
    repository: RepositoryRef,
    branch: string,
    options?: GitHostCallOptions,
  ): Promise<boolean> {
    const path = `/branches/${encodeURIComponent(checkedRef(branch))}/protection`;
    const protection = await this.read(repository, { administration: 'read' }, path, {}, options);
    return ReviewProtectionSchema.safeParse(protection).success;
  }

  private async read(
    repository: RepositoryRef,
    permissions: GitHubPermissions,
    path: string,
    query: Record<string, string>,
    options: GitHostCallOptions | undefined,
  ): Promise<unknown> {
    const response = await this.call(repository, permissions, options, (auth, repositoryPath) =>
      this.http.request({
        method: 'GET',
        path: `${repositoryPath}${path}`,
        query,
        auth,
        signal: options?.signal,
        // The body with GitHub's own rendering, never an answer confirmed
        // from the cache: a signed image address lasts five minutes.
        ...(options?.rendered === true
          ? { accept: GITHUB_FULL_MEDIA_TYPE, conditional: false }
          : {}),
      }),
    );
    options?.onValidator?.(response.etag);
    return response.body;
  }

  private async list(
    repository: RepositoryRef,
    permissions: GitHubPermissions,
    path: string,
    query: Record<string, string>,
    options: GitHostCallOptions | undefined,
  ): Promise<unknown[]> {
    const list = await this.call(repository, permissions, options, (auth, repositoryPath) =>
      this.http.requestList({
        method: 'GET',
        path: `${repositoryPath}${path}`,
        query: { ...query, per_page: PAGE_SIZE },
        auth,
        signal: options?.signal,
      }),
    );
    options?.onValidator?.(list.validator);
    return list.pages;
  }

  /**
   * Runs a call with a token for the repository and the given permissions,
   * and once more with a new token in two cases:
   * - GitHub answers 401: the token was revoked, or expired early;
   * - GitHub answers 404 and the name no longer designates the repository
   *   the token is bound to (renamed, and another repository took the name).
   *   One request tells; a 404 for an object that really is missing is
   *   reported as it is. When that request fails, its error is reported: a
   *   "not found" nobody could confirm would be read as "deleted".
   *
   * @param repository - The repository; validated here.
   * @param permissions - Permissions of the token.
   * @param options - Abort signal.
   * @param run - The call, given the credential and the repository's API path.
   * @returns What `run` returns.
   */
  private async call<T>(
    repository: RepositoryRef,
    permissions: GitHubPermissions,
    options: GitHostCallOptions | undefined,
    run: (auth: GitHubAuth, repositoryPath: string) => Promise<T>,
  ): Promise<T> {
    const checked = checkedRepository(repository);
    const path = `/repos/${encodeURIComponent(checked.owner)}/${encodeURIComponent(checked.name)}`;
    const token = await this.tokens.get(checked, permissions, { signal: options?.signal });
    try {
      return await run(token.auth, path);
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      if (error.kind === 'unauthorized') {
        this.tokens.invalidate(token.token);
      } else if (
        error.kind !== 'not_found' ||
        (await this.tokens.matches(checked, token, options?.signal))
      ) {
        throw error;
      }
    }
    const renewed = await this.tokens.get(checked, permissions, { signal: options?.signal });
    return run(renewed.auth, path);
  }
}

/**
 * Reads a refused merge as a {@link GitHostMergeRefusal}.
 *
 * @param error - What the merge call threw.
 * @returns The refusal for a 403, 405, 409 or 422 answer; any other error as it is.
 */
function gitHubMergeRefusal(error: unknown): unknown {
  if (!(error instanceof GitHostError) || error instanceof GitHostMergeRefusal) return error;
  const reason = ((): MergeRefusalReason | null => {
    switch (error.status) {
      case 409:
        return 'head_moved';
      case 405:
        return /merges? (commits )?are not allowed/i.test(error.message)
          ? 'method_not_allowed'
          : 'not_mergeable';
      case 422:
        return mentionsWorkflow(error.message) ? 'forbidden' : 'not_mergeable';
      case 403:
        return error.kind === 'forbidden' ? 'forbidden' : null;
      default:
        return null;
    }
  })();
  return reason === null ? error : new GitHostMergeRefusal(reason, error.message, error.status);
}

/**
 * Tells whether GitHub refused a write because it touches a workflow file.
 *
 * @param message - GitHub's message.
 * @returns True when it names a workflow.
 */
function mentionsWorkflow(message: string): boolean {
  return /workflow/i.test(message);
}

/**
 * Validates a commit SHA before it is sent.
 *
 * @param sha - The expected head commit.
 * @returns The SHA.
 * @throws GitHostError `validation` for anything but 40 or 64 hex digits.
 */
function checkedSha(sha: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
    throw new GitHostError('validation', 'Invalid commit SHA');
  }
  return sha;
}

/** Owner and repository names GitHub accepts; also keeps them a single path segment. */
const NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Validates a repository reference before it is put in a URL.
 *
 * @param repository - Reference to check.
 * @returns The reference.
 * @throws GitHostError `validation` when the owner or the name is not a
 *   GitHub name (`.` and `..` included: a URL would resolve them away).
 */
function checkedRepository(repository: RepositoryRef): RepositoryRef {
  if (!isRepositoryName(repository.owner) || !isRepositoryName(repository.name)) {
    throw new GitHostError('validation', 'Invalid repository owner or name');
  }
  return repository;
}

/**
 * Tells whether a string can be an owner or a repository name on GitHub.
 *
 * @param part - Owner or repository name.
 * @returns False for anything that is not one URL path segment of GitHub's
 *   characters, `.` and `..` included.
 */
function isRepositoryName(part: string): boolean {
  return NAME_PATTERN.test(part) && part !== '.' && part !== '..';
}

/**
 * Validates a pull request number.
 *
 * @param number - Number to check.
 * @returns The number.
 * @throws GitHostError `validation` when it is not a positive integer.
 */
function checkedNumber(number: number): number {
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new GitHostError('validation', 'Invalid pull request number');
  }
  return number;
}

/**
 * Validates a branch name or another git ref.
 *
 * @param ref - Ref to check.
 * @returns The ref.
 * @throws GitHostError `validation` when it is empty, too long, `.` or `..`,
 *   or contains whitespace or a control character (git forbids them all).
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
