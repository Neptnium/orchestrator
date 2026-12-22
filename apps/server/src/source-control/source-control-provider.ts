import { hasSourceControlCapability, type SourceControlCapability } from '@app/protocol';
import type { GitHostProvider, RepositoryRef } from '../git-host/git-host-provider.js';
import type { IssueTrackerProvider } from '../issue-trackers/issue-tracker-provider.js';
import type { SourceControlConnectionRecord } from './source-control-records.js';

/** Operations every connection offers. */
export type SourceControlRepositoryOperations = Pick<GitHostProvider, 'getRepository'>;

/** Operations of `repository_fetch` and `repository_push`. */
export type SourceControlCredentialOperations = Pick<GitHostProvider, 'issueRepositoryCredential'>;

/** Operations of `branches`. */
export type SourceControlBranchOperations = Pick<GitHostProvider, 'getBranch'>;

/** Operations of `change_requests`. */
export type SourceControlChangeRequestOperations = Pick<
  GitHostProvider,
  | 'findPullRequestsByHead'
  | 'getPullRequest'
  | 'createPullRequest'
  | 'updatePullRequest'
  | 'listPullRequestCommits'
  | 'mergePullRequest'
  | 'readMergeMethods'
  | 'readCommitAuthor'
>;

/** Operations of `checks`. */
export type SourceControlCheckOperations = Pick<GitHostProvider, 'listPullRequestChecks'>;

/** Operations of `reviews`. */
export type SourceControlReviewOperations = Pick<
  GitHostProvider,
  'listReviews' | 'listReviewComments'
>;

/**
 * One connection as the rest of the server uses it: its identity, what it
 * declares, and its operations grouped by capability (docs/protocol.md,
 * "The server side: `SourceControlProvider` and `GitHostProvider`").
 *
 * @remarks
 * A group is null when the connection does not declare its capability, so
 * an operation a connection does not declare is never called: the caller
 * answers as without it. The operations of a `vcs: 'git'` connection are
 * those of its {@link GitHostProvider}; `GitHostError` stays the error of
 * every one.
 */
export interface SourceControlProvider {
  /** The connection. */
  readonly connection: SourceControlConnectionRecord;
  /** Connection id. */
  readonly connectionId: string;
  /** The provider, for example `github`. */
  readonly provider: string;
  /** The version control system, `git` today. */
  readonly vcs: string;
  /** What the connection declares. */
  readonly capabilities: readonly string[];
  /**
   * Tells whether the connection declares a capability.
   *
   * @param capability - The capability.
   * @returns True when declared.
   */
  has(capability: SourceControlCapability): boolean;
  /** The repository issue tracker when the connected provider supports it. */
  readonly issueTracker?: (repository: RepositoryRef) => IssueTrackerProvider;
  /** Host-side approval verification when supported by this connection. */
  readonly requiresPullRequestReview?: NonNullable<GitHostProvider['requiresPullRequestReview']>;
  /**
   * Lists a pull request's changed files, when the host supports it and the
   * connection declares `change_requests` (the pull request view).
   */
  readonly listPullRequestFiles?: NonNullable<GitHostProvider['listPullRequestFiles']>;

  /** Every connection: read a repository. */
  readonly repositories: SourceControlRepositoryOperations;
  /** `repository_fetch` or `repository_push`: sandbox credentials. */
  readonly credentials: SourceControlCredentialOperations | null;
  /** `branches`. */
  readonly branches: SourceControlBranchOperations | null;
  /** `change_requests`. */
  readonly changeRequests: SourceControlChangeRequestOperations | null;
  /** `checks`. */
  readonly checks: SourceControlCheckOperations | null;
  /** `reviews`. */
  readonly reviews: SourceControlReviewOperations | null;
}

/**
 * Wraps a connection and its git operations as a {@link SourceControlProvider}.
 *
 * @param connection - The connection.
 * @param git - Its `GitHostProvider`.
 * @returns The provider.
 */
export function gitSourceControlProvider(
  connection: SourceControlConnectionRecord,
  git: GitHostProvider,
): SourceControlProvider {
  const has = (capability: SourceControlCapability): boolean =>
    hasSourceControlCapability(connection, capability);
  return {
    connection,
    connectionId: connection.id,
    provider: connection.provider,
    vcs: connection.vcs,
    capabilities: connection.capabilities,
    has,
    ...(git.issueTracker === undefined ? {} : { issueTracker: git.issueTracker.bind(git) }),
    ...(git.requiresPullRequestReview === undefined
      ? {}
      : {
          requiresPullRequestReview: git.requiresPullRequestReview.bind(git),
        }),
    ...(git.listPullRequestFiles === undefined || !has('change_requests')
      ? {}
      : { listPullRequestFiles: git.listPullRequestFiles.bind(git) }),
    repositories: { getRepository: (...args) => git.getRepository(...args) },
    credentials:
      has('repository_fetch') || has('repository_push')
        ? { issueRepositoryCredential: (...args) => git.issueRepositoryCredential(...args) }
        : null,
    branches: has('branches') ? { getBranch: (...args) => git.getBranch(...args) } : null,
    changeRequests: has('change_requests')
      ? {
          findPullRequestsByHead: (...args) => git.findPullRequestsByHead(...args),
          getPullRequest: (...args) => git.getPullRequest(...args),
          createPullRequest: (...args) => git.createPullRequest(...args),
          listPullRequestCommits: (...args) => git.listPullRequestCommits(...args),
          mergePullRequest: (...args) => git.mergePullRequest(...args),
          readMergeMethods: (...args) => git.readMergeMethods(...args),
          ...(git.readCommitAuthor === undefined
            ? {}
            : { readCommitAuthor: git.readCommitAuthor.bind(git) }),
          ...(git.updatePullRequest === undefined
            ? {}
            : { updatePullRequest: git.updatePullRequest.bind(git) }),
        }
      : null,
    checks: has('checks')
      ? { listPullRequestChecks: (...args) => git.listPullRequestChecks(...args) }
      : null,
    reviews: has('reviews')
      ? {
          listReviews: (...args) => git.listReviews(...args),
          listReviewComments: (...args) => git.listReviewComments(...args),
        }
      : null,
  };
}
