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
  readonly name = 'none';
  readonly configured = false;
  readonly credentialFormats = [];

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
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getRepository(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getBranch(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getPullRequest(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  findPullRequestsByHead(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  createPullRequest(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listPullRequestCommits(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listCheckRuns(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  getCombinedStatus(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listReviews(): Promise<never> {
    return refuse();
  }

  /**
   * Always fails.
   *
   * @returns Never resolves.
   */
  listReviewComments(): Promise<never> {
    return refuse();
  }
}

function refuse(): Promise<never> {
  return Promise.reject(
    new GitHostError('not_configured', 'No git host is configured on this server (ORCH_GIT_HOST)'),
  );
}
