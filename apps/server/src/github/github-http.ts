import { setTimeout as delay } from 'node:timers/promises';
import { GitHostError } from '../git-host/git-host-provider.js';
import { tracedFetch } from '../observability/tracing.js';

/** REST API version requested with every call. */
export const GITHUB_API_VERSION = '2022-11-28';

/** Wait before the first retry of a transient failure; doubles with every attempt. */
const TRANSIENT_BACKOFF_MS = 250;

/**
 * Wait assumed for a rate limit that says neither when it ends nor how long
 * to wait: GitHub asks for at least one minute.
 */
const UNSPECIFIED_RATE_LIMIT_WAIT_MS = 60_000;

/** Longest host-provided text copied into an error message. */
const ERROR_DETAIL_CHARS = 300;

/** Statuses whose `Location` header names where to send the request instead. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Redirects that ask for the same request again, method and body included. */
const SAME_REQUEST_REDIRECT_STATUSES: ReadonlySet<number> = new Set([307, 308]);

/** Most redirects followed for one attempt. */
const MAX_REDIRECTS = 5;

/** Items GitHub puts on a page when the call does not say (`per_page`). */
const DEFAULT_PAGE_SIZE = 30;

/** Minimal logger accepted by the GitHub client; `JsonLogger` satisfies it. */
export interface GitHubLogger {
  /** Logs a debug line. */
  debug(message: string, fields?: Record<string, unknown>): void;
  /** Logs an informational line. */
  info(message: string, fields?: Record<string, unknown>): void;
  /** Logs a warning. */
  warn(message: string, fields?: Record<string, unknown>): void;
}

/** Settings of a {@link GitHubHttp}. */
export interface GitHubHttpOptions {
  /** Base URL of the REST API, without a trailing slash. */
  apiUrl: string;
  /** `User-Agent` header; GitHub refuses requests without one. */
  userAgent: string;
  /** Logger. Lines carry method, path, status and timing, never a header or a body. */
  logger?: GitHubLogger;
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
  /** Size of the conditional-request cache, in characters of response text. Default 8 million. */
  responseCacheChars?: number;
  /** Most pages followed for one list. Default 50. */
  maxPages?: number;
  /** Clock, milliseconds since the epoch (tests replace it). */
  now?: () => number;
  /** Waits between retries (tests replace it). Rejects when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** The credential of one request. */
export interface GitHubAuth {
  /** Bearer token: an App JWT or an installation access token. Secret. */
  token: string;
  /**
   * Names what the token may access, without being secret (tokens rotate,
   * their scope does not). Cached responses are kept per scope, so a body
   * fetched with one scope is never returned to another.
   */
  scope: string;
  /** Names the rate limit the token counts against: the App, or one installation. */
  rateLimitKey: string;
}

/**
 * The credential of a call GitHub answers without authentication (the
 * conversion of an App manifest's code): no `Authorization` header.
 */
export const GITHUB_ANONYMOUS_AUTH: GitHubAuth = {
  token: '',
  scope: 'anonymous',
  rateLimitKey: 'anonymous',
};

/** One REST call. */
export interface GitHubRequest {
  /** HTTP method. */
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /**
   * Path below the API base URL, starting with `/`, with every variable part
   * percent-encoded. A following page is requested with the absolute URL the
   * host gave; it must stay inside the API.
   */
  path: string;
  /** Query parameters; absent values are skipped. */
  query?: Record<string, string | number | undefined>;
  /** JSON body. */
  body?: unknown;
  /** Credential. */
  auth: GitHubAuth;
  /** Aborts the call, waits included. */
  signal?: AbortSignal;
  /**
   * Whether repeating the call is harmless, so a 5xx answer or a network
   * failure may be retried. Defaults to true for `GET` only: a `POST` that
   * failed without an answer may have been applied.
   */
  retryTransient?: boolean;
  /**
   * False asks for the answer anew, without `If-None-Match`, when a cached
   * one exists. Defaults to true.
   */
  conditional?: boolean;
  /**
   * Media type asked for instead of `application/vnd.github+json`, for
   * another representation of the same resource (`full+json`: a body with
   * its rendered HTML). Its answers are cached apart from the default ones.
   */
  accept?: string;
}

/** A successful answer. */
export interface GitHubResponse {
  /** Final API URL after following allowed redirects. */
  url: string;
  /** Parsed JSON body; null when the body is empty. */
  body: unknown;
  /** True when the host answered 304 and `body` is the cached copy. */
  notModified: boolean;
  /** URL of the next page of a list; null on the last page. */
  nextUrl: string | null;
  /**
   * False when `nextUrl` is the cached one because a 304 carried no `Link`
   * header: the host did not say whether a next page exists now.
   */
  nextUrlConfirmed: boolean;
  /** `ETag` of the answer (of the cached copy after a 304); null when the host sent none. */
  etag: string | null;
}

/** Every page of a list, with what identifies its content. */
export interface GitHubList {
  /** The body of each page, in order. */
  pages: unknown[];
  /**
   * The `ETag` of every page, joined: it changes whenever a page does. Null
   * when a page had none.
   */
  validator: string | null;
}

interface CachedResponse {
  etag: string;
  text: string;
  link: string | null;
  chars: number;
}

/** Result of one attempt: an answer, or a failure that may be retried after a wait. */
type Attempt =
  | { done: true; response: GitHubResponse }
  | { done: false; retry: boolean; waitMs: number; error: GitHostError };

/**
 * HTTP transport of the GitHub client, on Node's `fetch`.
 *
 * @remarks
 * What every call gets:
 * - **Timeout**: each attempt, body included, is aborted after `timeoutMs`
 *   (`AbortSignal`); the caller's signal aborts attempts and waits.
 * - **Conditional requests**: a `GET` answer with an `ETag` is kept in a
 *   bounded in-memory cache and revalidated with `If-None-Match`. GitHub does
 *   not count a 304 against the rate limit, which makes polling cheap. The
 *   host is asked every time: the cache never answers on its own, so it
 *   cannot serve stale data, and losing it (a restart) only costs quota.
 *   A 304 confirms the body only. Its own `Link` header replaces the cached
 *   one, and {@link GitHubHttp.requestAllPages} does not take a cached
 *   "no next page" on trust when the page is full.
 * - **Rate limits**: primary (`x-ratelimit-remaining: 0`, wait until
 *   `x-ratelimit-reset`) and secondary (`retry-after`). The call waits and
 *   retries when the wait is short, otherwise fails with `rate_limited` and
 *   `retryAt`. Until then every call on the same limit fails the same way
 *   without reaching the host, as GitHub requires of integrations.
 * - **Transient failures** (5xx, network): retried with exponential backoff
 *   when the call is safe to repeat. A timeout is not retried.
 * - **Redirects**: followed here, one hop at a time, never by `fetch`, which
 *   would follow a `Location` anywhere: with the request body to another
 *   origin, and with the credential anywhere on the same origin. Every hop
 *   must stay inside the configured API (origin and base path), otherwise
 *   nothing is sent and the call fails. A `GET` follows 301, 302, 303, 307
 *   and 308; a `POST` only 307 and 308, which keep the method and the body.
 * - **Errors**: always a {@link GitHostError}; see {@link GitHubHttp.request}.
 *
 * Messages are built from the method, the path and GitHub's `message` field.
 * Request headers and response bodies never enter a message or a log line.
 */
export class GitHubHttp {
  private readonly base: URL;
  private readonly userAgent: string;
  private readonly logger: GitHubLogger | undefined;
  private readonly redact: (text: string) => string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxRetryWaitMs: number;
  private readonly cacheLimit: number;
  private readonly maxPages: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly cache = new Map<string, CachedResponse>();
  private cacheChars = 0;
  /** Rate limit key to the time before which the host refuses calls. */
  private readonly limitedUntil = new Map<string, number>();

  /**
   * Creates the transport.
   *
   * @param options - Base URL, limits and test seams.
   * @throws Error when `apiUrl` is not a URL.
   */
  constructor(options: GitHubHttpOptions) {
    this.base = new URL(options.apiUrl);
    this.userAgent = options.userAgent;
    this.logger = options.logger;
    this.redact = options.redact ?? ((text) => text);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 20_000;
    this.cacheLimit = options.responseCacheChars ?? 8_000_000;
    this.maxPages = options.maxPages ?? 50;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  /**
   * Sends one call, waiting and retrying as described on the class.
   *
   * @param request - The call.
   * @returns The answer, from the host or revalidated from the cache.
   * @throws GitHostError `unauthorized` (401), `forbidden` (403 that is not a
   *   rate limit), `not_found` (404, 410), `rate_limited` (403 or 429 with a
   *   rate limit), `validation` (other 4xx), `server` (5xx, or an answer that
   *   cannot be used), `timeout`, `transport`.
   */
  async request(request: GitHubRequest): Promise<GitHubResponse> {
    const url = this.resolve(request.path, request.query);
    const label = `GitHub ${request.method} ${url.pathname}`;
    const key = request.auth.rateLimitKey;
    // Network attempts made, and the rate limit deadline this call already
    // waited for: once waited out, the host is asked again whatever the
    // clock says (a timer can fire a little early).
    let attempts = 0;
    let waitedOut = 0;
    for (let round = 0; ; round += 1) {
      const limitedUntil = this.limitedUntil.get(key) ?? 0;
      const limitedMs = limitedUntil === waitedOut ? 0 : limitedUntil - this.now();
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
      if (outcome.error.kind === 'rate_limited') waitedOut = this.limitedUntil.get(key) ?? 0;
      this.logger?.warn('github call will be retried', {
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
   * @remarks
   * A list can grow past a page whose items did not change: the host then
   * answers 304 for that page. When the 304 carries a `Link` header it is the
   * one followed. When it carries none and the unchanged page is a full
   * array, nothing says whether a next page appeared, so the page is asked
   * once more without `If-None-Match`. That costs a request only for a list
   * that ends exactly on a page boundary. Pages that are objects (check
   * runs, combined status) repeat the total count, so a new item always
   * changes them. For the same reason the last page allowed by `maxPages`
   * is asked once more before a cached next link makes the list too long.
   *
   * @param request - The call for the first page.
   * @returns The body of each page, in order.
   * @throws GitHostError as {@link GitHubHttp.request}, and `server` when the
   *   list has more pages than `maxPages`: a truncated list would be read as
   *   complete.
   */
  async requestAllPages(request: GitHubRequest): Promise<unknown[]> {
    return (await this.requestList(request)).pages;
  }

  /**
   * Reads every page of a list, as {@link GitHubHttp.requestAllPages}, and
   * reports the validator of the whole list.
   *
   * @param request - The call for the first page.
   * @returns The pages and their joined `ETag`s.
   * @throws GitHostError as {@link GitHubHttp.requestAllPages}.
   */
  async requestList(request: GitHubRequest): Promise<GitHubList> {
    const pages: unknown[] = [];
    const etags: (string | null)[] = [];
    const list = (): GitHubList => ({
      pages,
      validator: etags.includes(null) ? null : etags.join(' '),
    });
    let next = request;
    for (;;) {
      let response = await this.request(next);
      if (!response.nextUrlConfirmed) {
        // A 304 without a Link header: the cached one may be out of date. It
        // matters in two places. A full page without a next link: a page may
        // have appeared. A next link on the last page allowed: the page that
        // made the list too long may be gone.
        const doubtful =
          response.nextUrl === null
            ? this.isFullPage(next, response.body)
            : pages.length + 1 >= this.maxPages;
        if (doubtful) response = await this.request({ ...next, conditional: false });
      }
      pages.push(response.body);
      etags.push(response.etag);
      if (response.nextUrl === null) return list();
      if (pages.length >= this.maxPages) {
        const path = this.resolve(request.path, undefined).pathname;
        throw new GitHostError(
          'server',
          `GitHub ${request.method} ${path}: more than ${this.maxPages} pages`,
        );
      }
      next = { ...request, path: response.nextUrl, query: undefined };
    }
  }

  /**
   * Tells whether a page of a list holds as many items as a page can.
   *
   * @param request - The call that returned the page.
   * @param body - Its body.
   * @returns True for an array at least as long as the page size asked.
   */
  private isFullPage(request: GitHubRequest, body: unknown): boolean {
    const asked = this.resolve(request.path, request.query).searchParams.get('per_page');
    const pageSize = Number(asked ?? Number.NaN);
    return (
      Array.isArray(body) &&
      body.length >= (Number.isFinite(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE)
    );
  }

  /**
   * Builds the URL of a call and checks that it stays inside the API, so a
   * token is never sent anywhere else (a `Link` header is host-provided).
   *
   * @param path - Path below the base URL, or an absolute URL.
   * @param query - Query parameters.
   * @returns The URL.
   * @throws GitHostError `server` when the URL is outside the API.
   */
  private resolve(path: string, query: GitHubRequest['query']): URL {
    const url = URL.parse(
      path.startsWith('/') ? `${this.base.href.replace(/\/+$/, '')}${path}` : path,
    );
    if (url === null || !this.inside(url)) {
      throw new GitHostError(
        'server',
        'GitHub call refused: the URL is outside the configured API',
      );
    }
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url;
  }

  /**
   * Tells whether a URL is inside the configured API: same origin, below the
   * base path, without credentials of its own. Only such a URL may receive a
   * token or a request body.
   *
   * @param url - URL to check, already normalised (no dot segments).
   * @returns True when a request may be sent there.
   */
  private inside(url: URL): boolean {
    const prefix = this.base.pathname.endsWith('/') ? this.base.pathname : `${this.base.pathname}/`;
    return (
      url.origin === this.base.origin &&
      url.pathname.startsWith(prefix) &&
      url.username === '' &&
      url.password === ''
    );
  }

  /**
   * Decides where a redirect leads, or refuses it.
   *
   * @param method - Method of the call.
   * @param status - Redirect status the host answered.
   * @param location - Its `Location` header.
   * @param from - URL that answered.
   * @param label - Call description for the error.
   * @param hops - Redirects already followed for this attempt.
   * @returns The next URL, inside the API.
   * @throws GitHostError `server` when the target is outside the configured
   *   API or not a URL, when the redirect would change the method of a
   *   `POST`, or after too many hops. Nothing has been sent to the target.
   */
  private redirectTarget(
    method: GitHubRequest['method'],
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
      // Following it the usual way would send a GET in place of the POST.
      throw refuse('a redirect that does not keep the method, not followed');
    }
    const target = URL.parse(location, from.href);
    if (target === null) throw refuse('a redirect without a usable target');
    if (!this.inside(target)) {
      const where = this.redact(`${target.origin}${target.pathname}`.slice(0, ERROR_DETAIL_CHARS));
      throw refuse(`redirected outside the configured API, to ${where}; not followed`);
    }
    return target;
  }

  private async attempt(
    request: GitHubRequest,
    url: URL,
    label: string,
    attempt: number,
  ): Promise<Attempt> {
    // A media type of its own is another representation: its own cache entry.
    const representation = request.accept === undefined ? '' : ` ${request.accept}`;
    const cacheKey =
      request.method === 'GET' ? `${request.auth.scope} ${url.href}${representation}` : null;
    const cached =
      cacheKey === null || request.conditional === false ? undefined : this.cache.get(cacheKey);
    const headers: Record<string, string> = {
      accept: request.accept ?? 'application/vnd.github+json',
      ...(request.auth.token === '' ? {} : { authorization: `Bearer ${request.auth.token}` }),
      'user-agent': this.userAgent,
      'x-github-api-version': GITHUB_API_VERSION,
    };
    if (cached !== undefined) headers['if-none-match'] = cached.etag;
    if (request.body !== undefined) headers['content-type'] = 'application/json';

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal =
      request.signal === undefined ? timeout : AbortSignal.any([timeout, request.signal]);
    const startedAt = performance.now();
    const transientWaitMs = TRANSIENT_BACKOFF_MS * 2 ** attempt;
    const retryTransient = request.retryTransient ?? request.method === 'GET';
    let status: number;
    let responseHeaders: Headers;
    let finalUrl: string;
    let text: string;
    try {
      const body = request.body === undefined ? undefined : JSON.stringify(request.body);
      for (let target = url, hops = 0; ; hops += 1) {
        const response = await tracedFetch('github', target, {
          method: request.method,
          headers,
          body,
          signal,
          // Each hop is checked by redirectTarget before anything is sent to it.
          redirect: 'manual',
        });
        status = response.status;
        const location = REDIRECT_STATUSES.has(status) ? response.headers.get('location') : null;
        if (location === null) {
          responseHeaders = response.headers;
          finalUrl = target.href;
          text = await response.text();
          break;
        }
        await response.body?.cancel();
        const next = this.redirectTarget(request.method, status, location, target, label, hops);
        this.logger?.debug('github call redirected', {
          method: request.method,
          path: target.pathname,
          status,
          to: next.pathname,
        });
        target = next;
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
    this.logger?.debug('github call', {
      method: request.method,
      path: url.pathname,
      status,
      ms: Math.round(performance.now() - startedAt),
    });

    if (status === 304) {
      if (cacheKey === null || cached === undefined) {
        throw new GitHostError('server', `${label}: 304 without a conditional request`, { status });
      }
      // A 304 confirms the body, not the pagination: its own Link header, when
      // it has one, is the current one (RFC 9111, 4.3.4) and replaces the cached.
      const currentLink = responseHeaders.get('link');
      const link = currentLink ?? cached.link;
      if (this.cache.get(cacheKey) === cached) {
        // Stored again, which also makes it the most recently used.
        this.remember(cacheKey, cached.etag, cached.text, link);
      }
      return {
        done: true,
        response: {
          body: parseBody(cached.text, label, status),
          notModified: true,
          url: finalUrl,
          nextUrl: nextPageUrl(link),
          nextUrlConfirmed: currentLink !== null,
          etag: cached.etag,
        },
      };
    }
    if (status >= 200 && status < 300) {
      const body = parseBody(text, label, status);
      const link = responseHeaders.get('link');
      if (cacheKey !== null) this.remember(cacheKey, responseHeaders.get('etag'), text, link);
      return {
        done: true,
        response: {
          body,
          notModified: false,
          url: finalUrl,
          nextUrl: nextPageUrl(link),
          nextUrlConfirmed: true,
          etag: responseHeaders.get('etag'),
        },
      };
    }

    const detail = this.redact(describeErrorBody(text));
    if (status === 403 || status === 429) {
      const waitMs = this.rateLimitWaitMs(status, responseHeaders, detail);
      if (waitMs !== null) {
        this.limitedUntil.set(request.auth.rateLimitKey, this.now() + waitMs);
        return this.rateLimited(label, waitMs, status);
      }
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
        `${label}: rate limited by GitHub until ${retryAt.toISOString()}`,
        { status, retryAt },
      ),
    };
  }

  /**
   * Tells whether a 403 or 429 answer is a rate limit, and how long to wait.
   *
   * @remarks
   * `retry-after` wins (secondary limits). Otherwise an exhausted quota waits
   * until `x-ratelimit-reset`, measured against the answer's own `date`
   * header so a local clock that is off does not shorten the wait.
   *
   * @param status - 403 or 429.
   * @param headers - Response headers.
   * @param detail - GitHub's error message.
   * @returns Milliseconds to wait, or null when the answer is not a rate limit.
   */
  private rateLimitWaitMs(status: number, headers: Headers, detail: string): number | null {
    const retryAfter = headers.get('retry-after');
    const exhausted = headers.get('x-ratelimit-remaining') === '0';
    if (status !== 429 && retryAfter === null && !exhausted && !/rate limit/i.test(detail)) {
      return null;
    }
    const seconds = retryAfter === null ? Number.NaN : Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const reset = Number(headers.get('x-ratelimit-reset') ?? Number.NaN);
    if (exhausted && Number.isFinite(reset)) {
      const hostNow = Date.parse(headers.get('date') ?? '');
      // One more second: both header values are whole seconds.
      return Math.max(0, reset * 1000 - (Number.isNaN(hostNow) ? this.now() : hostNow)) + 1000;
    }
    return UNSPECIFIED_RATE_LIMIT_WAIT_MS;
  }

  private remember(key: string, etag: string | null, text: string, link: string | null): void {
    const previous = this.cache.get(key);
    if (previous !== undefined) {
      this.cache.delete(key);
      this.cacheChars -= previous.chars;
    }
    if (etag === null) return;
    const chars = key.length + etag.length + text.length + (link?.length ?? 0);
    if (chars > this.cacheLimit) return;
    this.cache.set(key, { etag, text, link, chars });
    this.cacheChars += chars;
    for (const [oldestKey, oldest] of this.cache) {
      if (this.cacheChars <= this.cacheLimit) break;
      this.cache.delete(oldestKey);
      this.cacheChars -= oldest.chars;
    }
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
export function nextPageUrl(header: string | null): string | null {
  if (header === null) return null;
  for (const match of header.matchAll(/<([^>]*)>((?:\s*;\s*[^;,]+)*)/g)) {
    const rel = /;\s*rel\s*=\s*"?([^";]*)"?/i.exec(match[2] ?? '');
    if (rel?.[1]?.split(/\s+/).includes('next') === true) return match[1] ?? null;
  }
  return null;
}

/**
 * Summarises GitHub's error body: its `message` and the `errors` list.
 *
 * @param text - Response body.
 * @returns A short text; `no detail` when the body is not GitHub's JSON error shape.
 */
function describeErrorBody(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'no detail';
  }
  if (!isRecord(parsed)) return 'no detail';
  const parts: string[] = [];
  if (typeof parsed.message === 'string') parts.push(parsed.message);
  if (Array.isArray(parsed.errors)) {
    for (const item of parsed.errors as unknown[]) {
      if (typeof item === 'string') parts.push(item);
      else if (isRecord(item)) {
        const fields = typeof item.message === 'string' ? [item.message] : [item.field, item.code];
        const described = fields.filter((field) => typeof field === 'string').join(' ');
        if (described !== '') parts.push(described);
      }
    }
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
function describeFetchFailure(error: unknown): string {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  const code = isRecord(cause) && typeof cause.code === 'string' ? cause.code : null;
  return code === null ? 'network failure' : `network failure (${code})`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
