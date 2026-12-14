import {
  type GitHost,
  MAX_PULL_REQUEST_PREVIEW_CHECKS,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  parsePullRequestLink,
  type PullRequestDetail,
  type PullRequestLink,
  type PullRequestPreview,
  reviewStateOf,
  sourceControlRepositoryOf,
} from '@app/protocol';
import type { Db } from '../db/database.js';
import type { ProjectRow } from '../db/schema.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import type { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { openedPullRequestDetail } from './pull-request-detail.js';
import {
  checksOutcome,
  REVIEW_REQUIRED,
  toPullRequestDetail,
  toReviews,
  withFirstSeenTimes,
} from './pull-request-mapping.js';
import type { PullRequestPreviewCache } from './pull-request-preview-cache.js';

const LOOKUP_TIMEOUT_MS = 5_000;

type ProjectRepository = Pick<ProjectRow, 'id' | 'repo_url' | 'organization_id'>;

function belongsTo(link: PullRequestLink, repoUrl: string): boolean {
  const url = URL.parse(repoUrl);
  if (url === null || url.origin !== link.origin) return false;
  const repo = sourceControlRepositoryOf(link.provider, url.host, repoUrl);
  return (
    repo !== null &&
    repo.owner.toLowerCase() === link.repository.owner.toLowerCase() &&
    repo.name.toLowerCase() === link.repository.name.toLowerCase()
  );
}

function identity(link: PullRequestLink): string {
  return `${link.provider}:${link.url.toLowerCase()}`;
}

function previewChecks({
  state,
  items,
}: PullRequestDetail['checks']): PullRequestPreview['checks'] {
  return {
    state,
    items: items
      .slice(0, MAX_PULL_REQUEST_PREVIEW_CHECKS)
      .map(({ name, state: status }) => ({ name, state: status })),
  };
}

function previewOf(detail: PullRequestDetail): PullRequestPreview {
  return {
    title: detail.title.slice(0, MAX_PULL_REQUEST_TITLE_LENGTH),
    state: detail.state,
    head: detail.head.ref,
    base: detail.base.ref,
    author: detail.author,
    checks: previewChecks(detail.checks),
    reviewState: detail.reviews.state,
    updatedAt: detail.updatedAt,
  };
}

async function remotePreviews(
  registry: SourceControlRegistry,
  cache: PullRequestPreviewCache,
  project: ProjectRepository,
  providerKind: GitHost,
  links: PullRequestLink[],
  previews: Map<string, PullRequestPreview>,
): Promise<void> {
  const servings = await registry.forRepository(
    project.repo_url,
    project.organization_id,
    providerKind,
  );
  if (servings.length === 0) return;
  const connectionKey = servings.map(({ provider }) => [
    provider.connectionId,
    provider.connection.updatedAt.toISOString(),
  ]);
  let serving: ReturnType<typeof resolve> | undefined;
  function resolve() {
    return registry.useRepository(
      project.repo_url,
      project.organization_id,
      (match) => Promise.resolve(match),
      AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      providerKind,
    );
  }
  for (const link of links) {
    const key = identity(link);
    const preview = await cache.get(
      JSON.stringify([project.id, connectionKey, key]),
      link.origin,
      async () => {
        const { provider, canonical } = await (serving ??= resolve());
        if (provider.changeRequests === null || !belongsTo(link, canonical.url)) return null;
        const repository = { owner: canonical.owner, name: canonical.name, id: canonical.id };
        const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
        const pull = await provider.changeRequests.getPullRequest(repository, link.number, {
          signal,
        });
        const confirmed = parsePullRequestLink(pull.url);
        if (confirmed === null || identity(confirmed) !== key) return null;
        const detail = openedPullRequestDetail({
          host: providerKind,
          repository,
          details: pull,
          readAt: new Date(),
        });
        if (detail === null) return null;

        // Missing optional read permissions leave the title and state usable.
        let limited = false;
        const optional = async <T>(read: () => Promise<T>): Promise<T | null> => {
          if (limited) return null;
          try {
            return await read();
          } catch (error) {
            if (!(error instanceof GitHostError)) throw error;
            limited = error.kind === 'rate_limited';
            cache.recordFailure(link.origin, error);
            return null;
          }
        };
        const checks = provider.checks;
        const reviews = provider.reviews;
        const ci =
          checks === null
            ? null
            : await optional(() =>
                checks.listPullRequestChecks(repository, pull, {
                  signal,
                  readPart: (_part, read) => optional(read),
                }),
              );
        const reviewed =
          reviews === null
            ? null
            : await optional(() => reviews.listReviews(repository, link.number, { signal }));
        return {
          ...previewOf(detail),
          checks:
            ci === null || (ci.checkRuns === null && ci.status === null)
              ? null
              : previewChecks(checksOutcome(ci.checkRuns, ci.status)),
          reviewState:
            reviewed === null
              ? null
              : reviewStateOf(withFirstSeenTimes(toReviews(reviewed), [], new Date()), {
                  required: REVIEW_REQUIRED,
                  headCommit: pull.head.sha,
                }),
        };
      },
    );
    if (preview !== null) previews.set(key, preview);
  }
}

/**
 * Resolves chat PRs for a project that the caller has already authorized.
 * @param db - Database holding session-tracked pull requests.
 * @param registry - Selects the project's granted source-control connection.
 * @param cache - Short-lived remote previews.
 * @param project - The readable project, obtained from the database.
 * @param urls - Links in request order.
 * @returns One preview or null per link, in input order.
 */
export async function lookupPullRequestPreviews(
  db: Db,
  registry: SourceControlRegistry,
  cache: PullRequestPreviewCache,
  project: ProjectRepository,
  urls: string[],
): Promise<(PullRequestPreview | null)[]> {
  const requested = urls.map((url) => {
    const link = parsePullRequestLink(url);
    return link !== null && belongsTo(link, project.repo_url) ? link : null;
  });
  const links = new Map(
    requested.flatMap((link) => (link === null ? [] : [[identity(link), link] as const])),
  );
  if (links.size === 0) return urls.map(() => null);

  const rows = await db
    .selectFrom('pull_requests')
    .innerJoin('sessions', 'sessions.id', 'pull_requests.session_id')
    .selectAll('pull_requests')
    .where('sessions.project_id', '=', project.id)
    .where('pull_requests.number', 'in', [
      ...new Set([...links.values()].map(({ number }) => number)),
    ])
    .where('pull_requests.synced_at', 'is not', null)
    .orderBy('pull_requests.synced_at', 'desc')
    .execute();
  const previews = new Map<string, PullRequestPreview>();
  for (const row of rows) {
    const detail = toPullRequestDetail(row);
    if (detail === null) continue;
    const link = parsePullRequestLink(detail.url);
    if (link === null) continue;
    const key = identity(link);
    if (links.delete(key)) previews.set(key, previewOf(detail));
  }

  for (const provider of ['github', 'gitlab'] as const) {
    const remaining = [...links.values()].filter((link) => link.provider === provider);
    if (remaining.length > 0)
      await remotePreviews(registry, cache, project, provider, remaining, previews);
  }
  return requested.map((link) => (link === null ? null : (previews.get(identity(link)) ?? null)));
}
