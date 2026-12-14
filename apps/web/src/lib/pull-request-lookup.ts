import {
  MAX_PULL_REQUEST_LOOKUPS,
  PullRequestLookupSchema,
  type PullRequestPreview,
} from '@app/protocol';
import { apiJson } from './http';

type Resolve = (preview: PullRequestPreview | null) => void;

const pending = new Map<string, Map<string, Resolve[]>>();

async function flush(projectId: string, waiting: Map<string, Resolve[]>) {
  pending.delete(projectId);
  const items = [...waiting];
  for (let offset = 0; offset < items.length; offset += MAX_PULL_REQUEST_LOOKUPS) {
    const batch = items.slice(offset, offset + MAX_PULL_REQUEST_LOOKUPS);
    const query = new URLSearchParams(batch.map(([url]) => ['url', url]));
    let previews: (PullRequestPreview | null)[] | undefined;
    try {
      previews = await apiJson(
        'GET',
        `/api/projects/${encodeURIComponent(projectId)}/pull-requests/lookup?${query.toString()}`,
        PullRequestLookupSchema,
      );
    } catch {
      // A refused or unreachable project still has local link text.
    }
    batch.forEach(([, resolve], index) => {
      for (const receive of resolve) receive(previews?.[index] ?? null);
    });
  }
}

/**
 * Queues same-turn chat lookups together by project. Matching links in the
 * same batch share a slot; the caller's query cache deduplicates later reads.
 * @param projectId - The current session's project.
 * @param url - Canonical PR lookup URL without a query or fragment.
 * @returns The project-authorized metadata, or null when unavailable.
 */
export function lookupPullRequest(
  projectId: string,
  url: string,
): Promise<PullRequestPreview | null> {
  let batch = pending.get(projectId);
  if (batch === undefined) {
    const waiting = new Map<string, Resolve[]>();
    pending.set(projectId, waiting);
    queueMicrotask(() => {
      void flush(projectId, waiting);
    });
    batch = waiting;
  }
  const resolvers = batch.get(url) ?? [];
  batch.set(url, resolvers);
  return new Promise((resolve) => {
    resolvers.push(resolve);
  });
}
