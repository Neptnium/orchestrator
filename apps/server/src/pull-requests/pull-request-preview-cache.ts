import { GitHostError } from '../git-host/git-host-provider.js';
import type { PullRequestPreview } from '@app/protocol';

const TTL_MS = 30_000;
const RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_ENTRIES = 512;
const MAX_ACTIVE = 8;

interface Entry {
  expiresAt: number;
  preview: Promise<PullRequestPreview | null>;
}

/** Short-lived, rebuildable copies of remote previews. Tracked PRs always come from Postgres. */
export class PullRequestPreviewCache {
  private readonly entries = new Map<string, Entry>();
  private readonly retryAfter = new Map<string, number>();
  private active = 0;

  /**
   * Shares pending host reads and briefly caches their results, including misses.
   * @param key - Authorized project, active connections and PR identity.
   * @param host - Host receiving the request.
   * @param fetch - Read through the verified source-control connection.
   * @returns The preview or null when the provider is unavailable.
   */
  get(
    key: string,
    host: string,
    fetch: () => Promise<PullRequestPreview | null>,
  ): Promise<PullRequestPreview | null> {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (entry !== undefined && entry.expiresAt > now) return entry.preview;
    for (const [k, item] of this.entries) {
      if (item.expiresAt <= now) this.entries.delete(k);
    }
    for (const [k, retry] of this.retryAfter) {
      if (retry <= now) this.retryAfter.delete(k);
    }
    if (this.active >= MAX_ACTIVE || (this.retryAfter.get(host) ?? 0) > now) {
      return Promise.resolve(null);
    }
    if (this.entries.size >= MAX_ENTRIES) {
      for (const [k, item] of this.entries) {
        if (Number.isFinite(item.expiresAt)) {
          this.entries.delete(k);
          break;
        }
      }
    }
    this.active += 1;
    const pending: Entry = {
      expiresAt: Infinity,
      preview: Promise.resolve()
        .then(fetch)
        .catch((error: unknown) => {
          if (
            !(error instanceof GitHostError) &&
            !(error instanceof DOMException && error.name === 'TimeoutError')
          ) {
            throw error;
          }
          this.recordFailure(host, error);
          return null;
        })
        .finally(() => {
          pending.expiresAt = Date.now() + TTL_MS;
          this.active -= 1;
        }),
    };
    this.entries.set(key, pending);
    return pending.preview;
  }

  /**
   * Applies the host's Retry-After to uncached reads for all projects on that host.
   * @param host - Host receiving the request.
   * @param error - Failure from the source-control provider.
   */
  recordFailure(host: string, error: unknown): void {
    if (!(error instanceof GitHostError) || error.kind !== 'rate_limited') return;
    const until = error.retryAt?.getTime() ?? Date.now() + RATE_LIMIT_BACKOFF_MS;
    this.retryAfter.set(host, Math.max(until, this.retryAfter.get(host) ?? 0));
  }
}
