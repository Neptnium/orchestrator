import { GitHostError, type GitHostProvider } from './git-host-provider.js';

/**
 * {@link GitHostProvider} of a server without a git host (`ORCH_GIT_HOST`
 * unset or `none`).
 *
 * @remarks
 * Lets the rest of the server depend on a provider unconditionally: it
 * checks `configured` to hide a feature, or calls and gets a
 * `not_configured` {@link GitHostError}.
 */
export class UnconfiguredGitHostProvider implements GitHostProvider {
  readonly name: string;
  readonly configured: boolean;
  private readonly failure: () => GitHostError;

  /**
   * Builds the provider.
   *
   * @param options - `name` (default `none`) and `configured` (default
   *   false) as the provider reports them, and `failure`, the error every
   *   operation rejects with (default `not_configured`). A connection whose
   *   client cannot be built uses another failure.
   */
  constructor(options: { name?: string; configured?: boolean; failure?: () => GitHostError } = {}) {
    this.name = options.name ?? 'none';
    this.configured = options.configured ?? false;
    this.failure = options.failure ?? notConfigured;
  }

  /**
   * No URL designates a repository of a host that is not configured.
   *
   * @returns Always null.
   */
  repositoryOf(): null {
    return null;
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  issueRepositoryCredential(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getRepository(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getBranch(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getPullRequest(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  findPullRequestsByHead(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  createPullRequest(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  mergePullRequest(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  readMergeMethods(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  readCommitAuthor(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listPullRequestCommits(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listCheckRuns(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getCombinedStatus(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listPullRequestChecks(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listReviews(): Promise<never> {
    return Promise.reject(this.failure());
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listReviewComments(): Promise<never> {
    return Promise.reject(this.failure());
  }
}

/**
 * Builds the error of a server without a git host.
 *
 * @returns A `not_configured` error.
 */
function notConfigured(): GitHostError {
  return new GitHostError(
    'not_configured',
    'No git host is configured on this server (ORCH_GIT_HOST)',
  );
}
