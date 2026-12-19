import { HttpException, HttpStatus } from '@nestjs/common';
import { GitHostError } from '../git-host/git-host-provider.js';
import { TrackerRequestError } from '../issue-trackers/issue-tracker-provider.js';

const TTL_MS = 30_000;
const RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_ENTRIES = 256;

interface Entry<T> {
  expiresAt: number;
  value: Promise<T>;
}

/**
 * Short-lived copies of live provider reads for a session's document views
 * (its pull request's description and files, its linked issue).
 *
 * @remarks
 * The same pattern as `PullRequestPreviewCache`: one pending read shared by
 * concurrent viewers, the result kept for 30 seconds so re-rendering or
 * reopening a view does not call the provider again, and a host's
 * `Retry-After` honoured for every key on it. Unlike the preview cache, a
 * failure is not cached and not turned into null: the view shows the error
 * and its retry reads again. Nothing here is a source of truth; losing the
 * cache only costs a provider call.
 *
 * @typeParam T - What a read returns.
 */
export class DocumentReadCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly retryAfter = new Map<string, number>();

  /**
   * Returns the cached value of a key, or reads it once for all callers.
   *
   * @param key - Identity of what is read, including who may read it.
   * @param host - Provider host, for its rate limit.
   * @param read - The provider read.
   * @returns The value.
   * @throws HttpException 429 while the host's rate limit lasts, and
   *   whatever `read` throws (the entry is then dropped).
   */
  get(key: string, host: string, read: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (entry !== undefined && entry.expiresAt > now) return entry.value;
    for (const [k, item] of this.entries) if (item.expiresAt <= now) this.entries.delete(k);
    const retry = this.retryAfter.get(host) ?? 0;
    if (retry > now) return Promise.reject(rateLimited(retry));
    this.retryAfter.delete(host);
    if (this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (oldest.done !== true) this.entries.delete(oldest.value);
    }
    const pending: Entry<T> = {
      expiresAt: Infinity,
      value: Promise.resolve()
        .then(read)
        .then(
          (value) => {
            pending.expiresAt = Date.now() + TTL_MS;
            return value;
          },
          (error: unknown) => {
            if (this.entries.get(key) === pending) this.entries.delete(key);
            const until = rateLimitedUntil(error);
            if (until !== null) {
              this.retryAfter.set(host, Math.max(until, this.retryAfter.get(host) ?? 0));
            }
            throw error;
          },
        ),
    };
    this.entries.set(key, pending);
    return pending.value;
  }
}

/**
 * When a rate-limited provider accepts calls again: a git host's
 * `rate_limited` error or an issue tracker's 429, with their `Retry-After`
 * (a minute when they did not say).
 *
 * @param error - What a read threw.
 * @returns Epoch milliseconds, or null when the error is no rate limit.
 */
function rateLimitedUntil(error: unknown): number | null {
  if (error instanceof GitHostError && error.kind === 'rate_limited') {
    return error.retryAt?.getTime() ?? Date.now() + RATE_LIMIT_BACKOFF_MS;
  }
  if (error instanceof TrackerRequestError && error.status === 429) {
    return error.retryAt?.getTime() ?? Date.now() + RATE_LIMIT_BACKOFF_MS;
  }
  return null;
}

/**
 * The 429 answer of a rate-limited provider read.
 *
 * @param error - What a read threw.
 * @returns HttpException 429 with the wait, or null when the error is no rate limit.
 */
export function rateLimitProblem(error: unknown): HttpException | null {
  const until = rateLimitedUntil(error);
  return until === null ? null : rateLimited(until);
}

/**
 * The answer while a host's rate limit lasts.
 *
 * @param until - When the host accepts calls again (epoch milliseconds).
 * @returns HttpException 429 with the wait in its message.
 */
function rateLimited(until: number): HttpException {
  const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
  return new HttpException(
    `The provider is rate limiting requests. Try again in ${String(seconds)} s.`,
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/**
 * Maps a failed provider read of a document view to an HTTP answer with a
 * message the view can show as is (no provider response text).
 *
 * @param error - What the read threw.
 * @param what - What was read, for the messages ("pull request", "issue").
 * @returns The exception to throw.
 */
export function documentReadProblem(error: unknown, what: string): unknown {
  if (error instanceof HttpException) return error;
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return new HttpException(
      `The provider did not answer in time. Try again.`,
      HttpStatus.GATEWAY_TIMEOUT,
    );
  }
  if (!(error instanceof GitHostError)) return error;
  switch (error.kind) {
    case 'not_found':
      return new HttpException(`The ${what} was not found on the provider.`, HttpStatus.NOT_FOUND);
    case 'not_configured':
      return new HttpException(
        `No source control connection serves this repository.`,
        HttpStatus.NOT_IMPLEMENTED,
      );
    case 'rate_limited':
      return rateLimitProblem(error);
    case 'unauthorized':
    case 'forbidden':
      return new HttpException(
        `The provider refused access to the ${what}. Check the connection's permissions.`,
        HttpStatus.BAD_GATEWAY,
      );
    case 'timeout':
      return new HttpException(
        `The provider did not answer in time. Try again.`,
        HttpStatus.GATEWAY_TIMEOUT,
      );
    default:
      return new HttpException(
        `Could not reach the provider to read the ${what}. Try again.`,
        HttpStatus.BAD_GATEWAY,
      );
  }
}
