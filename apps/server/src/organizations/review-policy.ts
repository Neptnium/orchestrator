import type { PolicyLayers } from '@app/protocol';
import { GitHostError, type RepositoryRef } from '../git-host/git-host-provider.js';
import type { SourceControlProvider } from '../source-control/source-control-provider.js';

/**
 * Verifies the requirement at the git host, which owns the merge operation.
 * @param layers - Applicable organization and instance policies.
 * @param provider - The repository's granted connection.
 * @param repository - Canonical repository selected by that connection.
 * @param branch - The base of worker pull requests.
 * @param signal - Host request deadline.
 * @returns A policy refusal reason, or null when the operation may continue.
 */
export async function workerReviewRefusal(
  layers: PolicyLayers,
  provider: SourceControlProvider,
  repository: RepositoryRef,
  branch: string,
  signal: AbortSignal,
): Promise<string | null> {
  const required = layers.find(({ policy }) => policy.requirePullRequestReview === true);
  if (required === undefined) return null;
  try {
    if ((await provider.requiresPullRequestReview?.(repository, branch, { signal })) === true) {
      return null;
    }
  } catch (error) {
    // When the app is not installed this connection cannot serve the repository;
    // callers may still try the next granted connection.
    if (!(error instanceof GitHostError) || error.notInstalled) throw error;
  }
  return `The ${required.scope} policy requires pull request review. The source control connection could not verify required current-head approvals without bypass on ${branch}.`;
}
