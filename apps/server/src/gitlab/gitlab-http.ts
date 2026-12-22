import { setTimeout as delay } from 'node:timers/promises';
import { gitLabApiUrl } from '@app/protocol';
import { GitHostError } from '../git-host/git-host-provider.js';
import { tracedFetch } from '../observability/tracing.js';

/** Wait before the first retry of a transient failure; doubles with every attempt. */
const TRANSIENT_BACKOFF_MS = 250;

/** Wait assumed for a 429 that says neither when it ends nor how long to wait. */
const UNSPECIFIED_RATE_LIMIT_WAIT_MS = 60_000;

/** Longest host-provided text copied into an error message. */
const ERROR_DETAIL_CHARS = 300;

/** Statuses whose `Location` header names where to send the request instead. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Redirects that ask for the same request again, method and body included. */
const SAME_REQUEST_REDIRECT_STATUSES: ReadonlySet<number> = new Set([307, 308]);

/** Most redirects followed for one attempt. */
const MAX_REDIRECTS = 5;

/** Minimal logger accepted by the GitLab client; `JsonLogger` satisfies it. */
export interface GitLabLogger {
  /** Logs a debug line. */
  debug(message: string, fields?: Record<string, unknown>): void;
  /** Logs an informational line. */
  info(message: string, fields?: Record<string, unknown>): void;
  /** Logs a warning. */
  warn(message: string, fields?: Record<string, unknown>): void;
}

/** Settings of a {@link GitLabHttp}. */
export interface GitLabHttpOptions {
  /** Base URL of the GitLab (its origin); the API is `<baseUrl>/api/v4`. */
  baseUrl: string;
  /** `User-Agent` header. */
  userAgent: string;
  /** Logger. Lines carry method, path, status and timing, never a header or a body. */
  logger?: GitLabLogger;
  /** Removes known secrets from host-provided text before it enters an error message. */
  redact?: (text: string) => string;
  /** Time limit of one attempt, body included. Default 15 s. */
  timeoutMs?: number;
  /** Retries after the first attempt, for rate limits and transient failures. Default 3. */
  maxRetries?: number;
  /**
   * Longest wait accepted before a retry. A rate limit that asks for more
   * fails at once with `rate_limited` and its `retryAt`. Default 20 s.
   */
  maxRetryWaitMs?: number;
  /** Most pages followed for one list. Default 50. */
  maxPages?: number;
  /** Clock, milliseconds since the epoch (tests replace it). */
  now?: () => number;
  /** Waits between retries (tests replace it). Rejects when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** One REST call. */
export interface GitLabRequest {
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /**
   * Path below the API base URL (`/api/v4`), starting with `/`, with every
   * variable part percent-encoded (a project path's `/` as `%2F`). A
   * following page is requested with the absolute URL GitLab gave; it must
   * stay inside the API.
   */
  path: string;
  /** Query parameters; absent values are skipped. */
  query?: Record<string, string | number | undefined>;
  /** JSON body. */
  body?: unknown;
  /**
   * The OAuth access token (`Authorization: Bearer`). Secret. Empty: no
   * header, a read of public data.
   */
  token: string;
  /** Aborts the call, waits included. */
  signal?: AbortSignal;
  /**
   * Whether repeating the call is harmless, so a 5xx answer or a network
   * failure may be retried. Defaults to true for `GET` only.
   */
  retryTransient?: boolean;
}

/** A successful answer. */
export interface GitLabResponse {
  /** HTTP status. */
  status: number;
  /** Parsed JSON body; null when the body is empty. */
  body: unknown;
  /** URL of the next page of a list; null on the last page. */
  nextUrl: string | null;
}

/** Result of one attempt: an answer, or a failure that may be retried after a wait. */
type Attempt =
  | { done: true; response: GitLabResponse }
  | { done: false; retry: boolean; waitMs: number; error: GitHostError };

/**
 * HTTP transport of the GitLab client, on Node's `fetch`.
 *
 * @remarks
 * The rules of the GitHub client (docs/github.md, "Client behaviour"),
 * without its conditional requests (GitLab's REST API has no general ones):
 * - **Timeout** of each attempt, body included; the caller's signal aborts
 *   attempts and waits.
 * - **Rate limits**: a 429 waits `Retry-After`, else until `RateLimit-Reset`
 *   measured against the answer's `Date`, and retries when the wait is short;
 *   otherwise it fails with `rate_limited` and `retryAt`. Until then every
 *   call of this client (one GitLab user) fails the same way without
 *   reaching GitLab.
 * - **Transient failures** (5xx, network): retried with exponential backoff
 *   when the call is safe to repeat (`GET` by default). A timeout is not.
 * - **Redirects** are followed here, one hop at a time, only inside the API
 *   (same origin, below `/api/v4/`): a token is never sent anywhere else. A
 *   `GET` follows 301, 302, 303, 307 and 308; other methods only 307 and 308.
 * - **Errors**: always a {@link GitHostError}: 401 `unauthorized`, 403
 *   `forbidden`, 404 and 410 `not_found`, 409 and other 4xx `validation`, 429
 *   `rate_limited`, 5xx `server`, no answer `transport` or `timeout`.
 *
 * Messages are built from the method, the path and GitLab's `message` or
 * `error` fields. Request headers and response bodies never enter a message
 * or a log line.
 */
export class GitLabHttp {
  private readonly base: URL;
  private readonly userAgent: string;
  private readonly logger: GitLabLogger | undefined;
  private readonly redact: (text: string) => string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxRetryWaitMs: number;
  private readonly maxPages: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Time before which GitLab refuses calls of this client (its rate limit). */
  private limitedUntil = 0;

  /**
   * Creates the transport.
   *
   * @param options - Base URL, limits and test seams.
   * @throws Error when `baseUrl` is not a URL.
   */
  constructor(options: GitLabHttpOptions) {
    this.base = new URL(`${gitLabApiUrl(options.baseUrl.replace(/\/+$/, ''))}/`);
    this.userAgent = options.userAgent;
    this.logger = options.logger;
    this.redact = options.redact ?? ((text) => text);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 20_000;
    this.maxPages = options.maxPages ?? 50;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  /**
   * Sends one call, waiting and retrying as described on the class.
   *
   * @param request - The call.
   * @returns The answer.
   * @throws GitHostError as described on the class.
   */
  async request(request: GitLabRequest): Promise<GitLabResponse> {
    const url = this.resolve(request.path, request.query);
    const label = `GitLab ${request.method} ${url.pathname}`;
    let attempts = 0;
    let waitedOut = 0;
    for (let round = 0; ; round += 1) {
      const limitedMs = this.limitedUntil === waitedOut ? 0 : this.limitedUntil - this.now();
      let outcome: Attempt;
      if (limitedMs > 0) {
        outcome = this.rateLimited(label, limitedMs, null);
      } else {
        outcome = await this.attempt(request, url, label, attempts);
        attempts += 1;
      }
      if (outcome.done) return outcome.response;
      if (
        !outcome.retry ||
        attempts > this.maxRetries ||
        round > 2 * this.maxRetries ||
        outcome.waitMs > this.maxRetryWaitMs
      ) {
        throw outcome.error;
      }
      if (outcome.error.kind === 'rate_limited') waitedOut = this.limitedUntil;
      this.logger?.warn('gitlab call will be retried', {
        method: request.method,
        path: url.pathname,
        reason: outcome.error.kind,
        waitMs: outcome.waitMs,
        attempts,
      });
      try {
        await this.sleep(outcome.waitMs, request.signal);
      } catch {
        throw new GitHostError('transport', `${label}: aborted by the caller`);
      }
    }
  }

  /**
   * Reads every page of a list, following the `Link` header.
   *
   * @param request - The call for the first page (a `GET`).
   * @returns The body of each page, in order.
   * @throws GitHostError as {@link GitLabHttp.request}, and `server` when the
   *   list has more pages than `maxPages`: a truncated list would be read as
   *   complete.
   */
  async requestAllPages(request: GitLabRequest): Promise<unknown[]> {
    const pages: unknown[] = [];
    let next = request;
    for (;;) {
      const response = await this.request(next);
      pages.push(response.body);
      if (response.nextUrl === null) return pages;
      if (pages.length >= this.maxPages) {
        const path = this.resolve(request.path, undefined).pathname;
        throw new GitHostError(
          'server',
          `GitLab ${request.method} ${path}: more than ${this.maxPages} pages`,
        );
      }
      next = { ...request, path: response.nextUrl, query: undefined };
    }
  }

  /**
   * Builds the URL of a call and checks that it stays inside the API.
   *
   * @param path - Path below the API base URL, or an absolute URL.
   * @param query - Query parameters.
   * @returns The URL.
   * @throws GitHostError `server` when the URL is outside the API.
   */
  private resolve(path: string, query: GitLabRequest['query']): URL {
    const url = URL.parse(
      path.startsWith('/') ? `${this.base.href.replace(/\/+$/, '')}${path}` : path,
    );
    if (url === null || !this.inside(url)) {
      throw new GitHostError('server', 'GitLab call refused: the URL is outside the GitLab API');
    }
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url;
  }

  /**
   * Tells whether a URL is inside the API: same origin, below `/api/v4/`,
   * without credentials of its own.
   *
   * @param url - URL to check, already normalised.
   * @returns True when a request may be sent there.
   */
  private inside(url: URL): boolean {
    return (
      url.origin === this.base.origin &&
      url.pathname.startsWith(this.base.pathname) &&
      url.username === '' &&
      url.password === ''
    );
  }

  /**
   * Decides where a redirect leads, or refuses it.
   *
   * @param method - Method of the call.
   * @param status - Redirect status GitLab answered.
   * @param location - Its `Location` header.
   * @param from - URL that answered.
   * @param label - Call description for the error.
   * @param hops - Redirects already followed for this attempt.
   * @returns The next URL, inside the API.
   * @throws GitHostError `server` when the target is outside the API, the
   *   redirect would change the method, or after too many hops.
   */
  private redirectTarget(
    method: GitLabRequest['method'],
    status: number,
    location: string,
    from: URL,
    label: string,
    hops: number,
  ): URL {
    const refuse = (reason: string): GitHostError =>
      new GitHostError('server', `${label} answered ${status}: ${reason}`, { status });
    if (hops >= MAX_REDIRECTS) throw refuse('too many redirects');
    if (method !== 'GET' && !SAME_REQUEST_REDIRECT_STATUSES.has(status)) {
      throw refuse('a redirect that does not keep the method, not followed');
    }
    const target = URL.parse(location, from.href);
    if (target === null) throw refuse('a redirect without a usable target');
    if (!this.inside(target)) {
      const where = this.redact(`${target.origin}${target.pathname}`.slice(0, ERROR_DETAIL_CHARS));
      throw refuse(`redirected outside the GitLab API, to ${where}; not followed`);
    }
    return target;
  }

  private async attempt(
    request: GitLabRequest,
    url: URL,
    label: string,
    attempt: number,
  ): Promise<Attempt> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.userAgent,
    };
    // An empty token reads public data without a credential.
    if (request.token !== '') headers.authorization = `Bearer ${request.token}`;
    if (request.body !== undefined) headers['content-type'] = 'application/json';
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal =
      request.signal === undefined ? timeout : AbortSignal.any([timeout, request.signal]);
    const startedAt = performance.now();
    const transientWaitMs = TRANSIENT_BACKOFF_MS * 2 ** attempt;
    const retryTransient = request.retryTransient ?? request.method === 'GET';
    let status: number;
    let responseHeaders: Headers;
    let text: string;
    try {
      const body = request.body === undefined ? undefined : JSON.stringify(request.body);
      for (let target = url, hops = 0; ; hops += 1) {
        const response = await tracedFetch('gitlab', target, {
          method: request.method,
          headers,
          body,
          signal,
          redirect: 'manual',
        });
        status = response.status;
        const location = REDIRECT_STATUSES.has(status) ? response.headers.get('location') : null;
        if (location === null) {
          responseHeaders = response.headers;
          text = await response.text();
          break;
        }
        await response.body?.cancel();
        target = this.redirectTarget(request.method, status, location, target, label, hops);
      }
    } catch (error) {
      if (error instanceof GitHostError) throw error;
      if (request.signal?.aborted === true) {
        throw new GitHostError('transport', `${label}: aborted by the caller`);
      }
      if (timeout.aborted) {
        throw new GitHostError('timeout', `${label}: no answer within ${this.timeoutMs} ms`);
      }
      return {
        done: false,
        retry: retryTransient,
        waitMs: transientWaitMs,
        error: new GitHostError('transport', `${label}: ${describeFetchFailure(error)}`),
      };
    }
    this.logger?.debug('gitlab call', {
      method: request.method,
      path: url.pathname,
      status,
      ms: Math.round(performance.now() - startedAt),
    });

    if (status >= 200 && status < 300) {
      return {
        done: true,
        response: {
          status,
          body: parseBody(text, label, status),
          nextUrl: nextPageUrl(responseHeaders.get('link')),
        },
      };
    }
    const detail = this.redact(describeErrorBody(text));
    if (status === 429) {
      const waitMs = this.rateLimitWaitMs(responseHeaders);
      this.limitedUntil = this.now() + waitMs;
      return this.rateLimited(label, waitMs, status);
    }
    if (status >= 500) {
      return {
        done: false,
        retry: retryTransient,
        waitMs: transientWaitMs,
        error: new GitHostError('server', `${label} answered ${status}: ${detail}`, { status }),
      };
    }
    const kind =
      status === 401
        ? 'unauthorized'
        : status === 403
          ? 'forbidden'
          : status === 404 || status === 410
            ? 'not_found'
            : status >= 400
              ? 'validation'
              : 'server';
    throw new GitHostError(kind, `${label} answered ${status}: ${detail}`, { status });
  }

  private rateLimited(label: string, waitMs: number, status: number | null): Attempt {
    const retryAt = new Date(this.now() + waitMs);
    return {
      done: false,
      retry: true,
      waitMs,
      error: new GitHostError(
        'rate_limited',
        `${label}: rate limited by GitLab until ${retryAt.toISOString()}`,
        { status, retryAt },
      ),
    };
  }

  /**
   * Tells how long a 429 asks to wait: `Retry-After` (seconds), else until
   * `RateLimit-Reset` (seconds since the epoch) measured against the answer's
   * own `Date`, so a local clock that is off does not shorten the wait.
   *
   * @param headers - Response headers.
   * @returns Milliseconds to wait.
   */
  private rateLimitWaitMs(headers: Headers): number {
    const retryAfter = Number(headers.get('retry-after') ?? Number.NaN);
    if (Number.isFinite(retryAfter) && retryAfter >= 0) return Math.ceil(retryAfter * 1000);
    const reset = Number(headers.get('ratelimit-reset') ?? Number.NaN);
    if (Number.isFinite(reset)) {
      const hostNow = Date.parse(headers.get('date') ?? '');
      return Math.max(0, reset * 1000 - (Number.isNaN(hostNow) ? this.now() : hostNow)) + 1000;
    }
    return UNSPECIFIED_RATE_LIMIT_WAIT_MS;
  }
}

/**
 * Parses a JSON response body.
 *
 * @param text - Body text.
 * @param label - Call description for the error.
 * @param status - HTTP status for the error.
 * @returns The parsed value; null for an empty body.
 * @throws GitHostError `server` when the body is not JSON. The body is not quoted.
 */
function parseBody(text: string, label: string, status: number): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GitHostError('server', `${label} answered ${status} with a body that is not JSON`, {
      status,
    });
  }
}

/**
 * Extracts the URL of the next page from a `Link` header.
 *
 * @param header - Header value, or null.
 * @returns The URL marked `rel="next"`, or null.
 */
function nextPageUrl(header: string | null): string | null {
  if (header === null) return null;
  for (const match of header.matchAll(/<([^>]*)>((?:\s*;\s*[^;,]+)*)/g)) {
    const rel = /;\s*rel\s*=\s*"?([^";]*)"?/i.exec(match[2] ?? '');
    if (rel?.[1]?.split(/\s+/).includes('next') === true) return match[1] ?? null;
  }
  return null;
}

/**
 * Summarises GitLab's error body: `message` (a text, a list, or fields with
 * their messages) or `error` with `error_description`.
 *
 * @param text - Response body.
 * @returns A short text; `no detail` when the body says nothing usable.
 */
export function describeErrorBody(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'no detail';
  }
  if (!isRecord(parsed)) return 'no detail';
  const parts: string[] = [];
  const add = (value: unknown, prefix = ''): void => {
    if (typeof value === 'string') parts.push(`${prefix}${value}`);
    else if (Array.isArray(value)) for (const item of value) add(item, prefix);
    else if (isRecord(value)) {
      for (const [field, messages] of Object.entries(value)) add(messages, `${field} `);
    }
  };
  add(parsed.message);
  if (typeof parsed.error === 'string') {
    parts.push(
      typeof parsed.error_description === 'string'
        ? `${parsed.error}: ${parsed.error_description}`
        : parsed.error,
    );
  }
  const detail = parts.join('; ');
  if (detail === '') return 'no detail';
  return detail.length > ERROR_DETAIL_CHARS ? `${detail.slice(0, ERROR_DETAIL_CHARS)}…` : detail;
}

/**
 * Describes why `fetch` rejected, with the system error code only: the
 * error's own message can quote the request.
 *
 * @param error - What `fetch` rejected with.
 * @returns A short reason, for example `network failure (ECONNREFUSED)`.
 */
export function describeFetchFailure(error: unknown): string {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  const code = isRecord(cause) && typeof cause.code === 'string' ? cause.code : null;
  return code === null ? 'network failure' : `network failure (${code})`;
}

/**
 * Tells whether a value is a non-null object.
 *
 * @param value - Any value.
 * @returns True for an object or an array.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
