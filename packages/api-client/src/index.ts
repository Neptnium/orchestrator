import {
  ApiErrorSchema,
  CommandAcceptedSchema,
  EventsPageSchema,
  IdSchema,
  MeSchema,
  ProjectListSchema,
  PullRequestDetailSchema,
  SessionDetailSchema,
  SessionEventSchema,
  SessionReviewsSchema,
  SessionSummarySchema,
  SSE_EVENT_NAMES,
  type CommandAccepted,
  type CreateSessionRequest,
  type EventsPage,
  type Me,
  type OrganizationFilterQuery,
  type PermissionAnswerRequest,
  type ProjectList,
  type PromptRequest,
  type PullRequestDetail,
  type SessionDetail,
  type SessionEvent,
  type SessionListQuery,
  type SessionReviews,
  type SessionSummary,
} from '@app/protocol';
import { ApiClientError, ApiHttpError } from './errors.js';
import { readSse } from './sse.js';

export { ApiClientError, ApiHttpError } from './errors.js';

/** Connection settings for the public API client. */
export interface ApiClientOptions {
  /** HTTP(S) URL of the server, optionally including a reverse proxy path. */
  url: string;
  /** Personal access token sent as a Bearer credential. */
  token: string;
  /** Fetch implementation. Defaults to the runtime's global fetch. */
  fetch?: typeof globalThis.fetch;
}

/** One replayable session event or an ephemeral stream snapshot. */
export type SessionStreamFrame =
  | { type: 'session-event'; data: SessionEvent }
  | { type: 'status'; data: SessionDetail }
  | { type: 'pull-request'; data: PullRequestDetail | null }
  | { type: 'reviews'; data: SessionReviews };

/** A page of stored events and its continuation cursor. */
export type SessionEventsPage = Omit<EventsPage, 'events'> & { events: SessionEvent[] };

/** Options for replaying and following a session's timeline. */
export interface SessionStreamOptions {
  /** Exclusive starting sequence number. Defaults to zero. */
  after?: number;
  /** Aborts the stream and any scheduled reconnect. */
  signal?: AbortSignal;
}

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

const sessionListSchema = SessionSummarySchema.array();
// The protocol's discriminated schema checks the payload against the event type.
const sessionEventSchema = SessionEventSchema.transform((event) => event as SessionEvent);
const sessionEventsPageSchema = EventsPageSchema.extend({ events: sessionEventSchema.array() });
const pullRequestSnapshotSchema = PullRequestDetailSchema.nullable();
const streamMediaType = /^text\/event-stream(?:\s*;|$)/i;
const maxRetryDelay = 30_000;

function decode<T>(schema: Schema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new ApiClientError('response', 'The server returned an invalid response.');
  return parsed.data;
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiClientError('response', 'The server returned invalid JSON.');
  }
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  return search.size === 0 ? '' : `?${search.toString()}`;
}

function sessionPath(id: string): string {
  if (!IdSchema.safeParse(id).success) throw new ApiClientError('input', 'Invalid session ID.');
  return `api/sessions/${encodeURIComponent(id)}`;
}

function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}

/** Fetch-based client for the personal access token routes. */
export class ApiClient {
  readonly #base: URL;
  readonly #token: string;
  readonly #fetch: typeof globalThis.fetch;

  /**
   * Creates a client for one server and token.
   * @param options - Server address, token and optional fetch implementation.
   * @throws ApiClientError when the URL or token cannot be used.
   */
  constructor(options: ApiClientOptions) {
    const url = URL.parse(options.url);
    if (
      url === null ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      throw new ApiClientError(
        'input',
        'Use an HTTP(S) server URL without credentials, query or fragment.',
      );
    }
    if (!/^[\x21-\x7e]+$/.test(options.token)) {
      throw new ApiClientError('input', 'Use a nonempty personal access token without whitespace.');
    }
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    this.#base = url;
    this.#token = options.token;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Returns the identity and current organization of the token owner.
   * @param signal - Optional cancellation signal.
   * @returns The authenticated user.
   */
  whoami(signal?: AbortSignal): Promise<Me> {
    return this.#json(MeSchema, 'api/auth/me', { signal });
  }

  /**
   * Lists projects visible to the token owner.
   * @param filters - Optional organization override.
   * @param signal - Optional cancellation signal.
   * @returns The visible projects.
   */
  listProjects(filters: OrganizationFilterQuery = {}, signal?: AbortSignal): Promise<ProjectList> {
    return this.#json(ProjectListSchema, `api/projects${query(filters)}`, { signal });
  }

  /**
   * Lists sessions visible to the token owner.
   * @param filters - Optional project, organization and archive filters.
   * @param signal - Optional cancellation signal.
   * @returns The visible sessions.
   */
  listSessions(filters: SessionListQuery = {}, signal?: AbortSignal): Promise<SessionSummary[]> {
    return this.#json(sessionListSchema, `api/sessions${query(filters)}`, { signal });
  }

  /**
   * Starts a session.
   * @param input - Session creation options.
   * @param signal - Optional cancellation signal.
   * @returns The new session and its provisioning status.
   */
  createSession(input: CreateSessionRequest, signal?: AbortSignal): Promise<SessionDetail> {
    return this.#json(SessionDetailSchema, 'api/sessions', { body: input, signal });
  }

  /**
   * Fetches one session including its repository, branch and sandbox.
   * @param id - Session ID.
   * @param signal - Optional cancellation signal.
   * @returns Session details.
   */
  getSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
    return this.#json(SessionDetailSchema, sessionPath(id), { signal });
  }

  /**
   * Queues a prompt for the session's runner.
   * @param id - Session ID.
   * @param input - Prompt text and optional attachment IDs.
   * @param signal - Optional cancellation signal.
   * @returns The queued command.
   */
  sendPrompt(
    id: string,
    input: Pick<PromptRequest, 'text'> & Partial<Pick<PromptRequest, 'attachmentIds'>>,
    signal?: AbortSignal,
  ): Promise<CommandAccepted> {
    return this.#json(CommandAcceptedSchema, `${sessionPath(id)}/prompts`, { body: input, signal });
  }

  /**
   * Requests asynchronous session stop.
   * @param id - Session ID.
   * @param signal - Optional cancellation signal.
   * @returns The session with its current status.
   */
  stopSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
    return this.#json(SessionDetailSchema, `${sessionPath(id)}/stop`, { method: 'POST', signal });
  }

  /**
   * Queues a decision for a pending permission request.
   * @param id - Session ID.
   * @param requestId - Request ID from the permission event.
   * @param input - Decision and optional matching option ID.
   * @param signal - Optional cancellation signal.
   * @returns The queued command.
   * @throws ApiClientError when the request ID cannot identify a permission.
   */
  answerPermission(
    id: string,
    requestId: string,
    input: PermissionAnswerRequest,
    signal?: AbortSignal,
  ): Promise<CommandAccepted> {
    if (requestId === '' || requestId === '.' || requestId === '..') {
      throw new ApiClientError('input', 'Invalid permission request ID.');
    }
    const path = `${sessionPath(id)}/permissions/${encodeURIComponent(requestId)}`;
    return this.#json(CommandAcceptedSchema, path, { body: input, signal });
  }

  /**
   * Reads a page of persisted session events.
   * @param id - Session ID.
   * @param options - Exclusive starting sequence, page size and cancellation signal.
   * @returns Events and the next page cursor.
   */
  listEvents(
    id: string,
    options: { after?: number; limit?: number; signal?: AbortSignal } = {},
  ): Promise<SessionEventsPage> {
    const { after, limit, signal } = options;
    return this.#json(
      sessionEventsPageSchema,
      `${sessionPath(id)}/events${query({ after, limit })}`,
      { signal },
    );
  }

  /**
   * Replays and follows a session. Transient disconnects resume with
   * Last-Event-ID. Authentication, other 4xx responses and malformed frames
   * fail the iterator. Breaking iteration releases the stream.
   * @param id - Session ID.
   * @param options - Replay cursor and cancellation signal.
   * @returns Session events and any current snapshots sent by the server.
   * @throws ApiClientError for an invalid cursor or an invalid response, or ApiHttpError for an HTTP refusal.
   */
  async *streamSession(
    id: string,
    options: SessionStreamOptions = {},
  ): AsyncGenerator<SessionStreamFrame, void> {
    const { signal } = options;
    let cursor = options.after ?? 0;
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new ApiClientError('input', 'The starting sequence must be a nonnegative integer.');
    }
    const path = `${sessionPath(id)}/stream`;
    let retry = 1000;
    let delay = retry;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const response = await this.#request(path, {
          signal,
          headers: { Accept: 'text/event-stream', 'Last-Event-ID': String(cursor) },
        });
        if (response.status === 204) return;
        if (
          response.body === null ||
          !streamMediaType.test(response.headers.get('content-type') ?? '')
        ) {
          await response.body?.cancel().catch(() => undefined);
          throw new ApiClientError('response', 'The server did not return an event stream.');
        }
        for await (const frame of readSse(response.body, signal)) {
          signal?.throwIfAborted();
          if (frame.retry !== undefined) {
            retry = Math.max(100, Math.min(frame.retry, maxRetryDelay));
            delay = Math.max(delay, retry);
          }
          if (frame.data === undefined) continue;
          switch (frame.event) {
            case SSE_EVENT_NAMES.sessionEvent: {
              const event = decode(sessionEventSchema, readJson(frame.data));
              if (frame.id !== String(event.seq)) {
                throw new ApiClientError(
                  'response',
                  'The server returned an inconsistent event cursor.',
                );
              }
              if (event.seq <= cursor) continue;
              cursor = event.seq;
              delay = retry;
              yield { type: 'session-event', data: event };
              break;
            }
            case SSE_EVENT_NAMES.status:
              yield { type: 'status', data: decode(SessionDetailSchema, readJson(frame.data)) };
              break;
            case SSE_EVENT_NAMES.pullRequest:
              yield {
                type: 'pull-request',
                data: decode(pullRequestSnapshotSchema, readJson(frame.data)),
              };
              break;
            case SSE_EVENT_NAMES.reviews:
              yield { type: 'reviews', data: decode(SessionReviewsSchema, readJson(frame.data)) };
              break;
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        const retryable =
          (error instanceof ApiClientError && error.kind === 'network') ||
          (error instanceof ApiHttpError && error.status >= 500);
        if (!retryable) throw error;
      }
      await waitForRetry(delay, signal);
      delay = Math.min(delay * 2, maxRetryDelay);
    }
  }

  async #json<T>(
    schema: Schema<T>,
    path: string,
    options: { method?: string; body?: object; signal?: AbortSignal },
  ): Promise<T> {
    const { body, method = body === undefined ? 'GET' : 'POST', signal } = options;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await this.#request(path, {
      method,
      signal,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text().catch(() => {
      signal?.throwIfAborted();
      throw new ApiClientError('network', 'The server response was interrupted.');
    });
    return decode(schema, readJson(text));
  }

  async #request(path: string, options: RequestInit): Promise<Response> {
    const headers = new Headers(options.headers);
    headers.set('Authorization', `Bearer ${this.#token}`);
    const response = await this.#fetch(new URL(path, this.#base), {
      ...options,
      headers,
      credentials: 'omit',
      redirect: 'manual',
    }).catch(() => {
      options.signal?.throwIfAborted();
      throw new ApiClientError('network', 'Could not reach the server.');
    });
    if (response.ok) return response;
    const value: unknown = await response.json().catch(() => undefined);
    options.signal?.throwIfAborted();
    const parsed = ApiErrorSchema.safeParse(value);
    const redact = (text: string) => text.replaceAll(this.#token, '[redacted]');
    throw new ApiHttpError(
      response.status,
      parsed.success
        ? { ...parsed.data, error: redact(parsed.data.error), message: redact(parsed.data.message) }
        : undefined,
      response.headers.get('retry-after'),
    );
  }
}
