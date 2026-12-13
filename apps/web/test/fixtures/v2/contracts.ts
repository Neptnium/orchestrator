import type { ProjectSnapshot, SessionDetail, SessionEvent } from '@app/protocol';

/** A request the mock answers. */
export interface MockRequest {
  /** HTTP method, upper case. */
  method: string;
  /** Browser origin, for routes that return a shareable URL. */
  origin?: string;
  /** URL path, starting with `/api/`. */
  pathname: string;
  /** Query string parameters. */
  searchParams: URLSearchParams;
  /** Decoded JSON body of a mutation, if any. */
  body?: unknown;
}

/** The mock's answer. */
export interface MockResponse {
  /** HTTP status. */
  status: number;
  /** Content type of `body` (`application/json` unless the body is empty). */
  contentType: string;
  /** Response body (JSON text, or empty). */
  body: string;
}

/** Mock scenario state. Features can augment this interface with optional fields. */
export interface MockApiOptions {
  /** Whether the user is logged in. */
  authenticated: boolean;
}

/** One endpoint in a feature's mock API contribution. */
export interface MockRoute {
  /** Uppercase method. Omit only for a fallback used after method-specific routes. */
  method?: string;
  /** An exact path or a regular expression with no stateful flags. */
  path: string | RegExp;
  /** Whether the route is available without a session cookie. */
  public?: boolean;
  /** Answers a matching request, with any regular expression captures. */
  respond: (
    request: MockRequest,
    options: Readonly<MockApiOptions>,
    match: readonly string[],
  ) => MockResponse;
  /**
   * Updates the test app's state after a response, including responses
   * overridden by a test. Receives the request and the current state too,
   * for state that builds up (connections removed one after another).
   */
  update?: (
    response: MockResponse,
    request: MockRequest,
    options: Readonly<MockApiOptions>,
  ) => Partial<MockApiOptions>;
}

/** What the stream of one session replays. */
export interface SessionStreamFixture {
  /** The `status` frame (a session detail). */
  status: SessionDetail;
  /** The `session-event` frames, in seq order. */
  events: SessionEvent[];
}

/** A named value to validate against its schema. */
export interface FixtureSample {
  /** A description used in test output. */
  name: string;
  /** A runtime validator, typically a protocol schema. */
  schema: { parse(value: unknown): unknown };
  /** The value as supplied to the mock. */
  value: unknown;
}

/** A named server-sent frame from a feature's mock stream. */
export interface StreamFrame {
  /** SSE event name. */
  event: string;
  /** Protocol payload for the event. */
  data: unknown;
}

/** The default export of a feature's `fixtures.ts`. */
export interface FixtureContribution {
  /** REST endpoints this feature serves. */
  routes?: readonly MockRoute[];
  /** Static fixtures to check with their schemas. */
  samples?: readonly FixtureSample[];
  /** Sessions replayed by the mock EventSource, keyed by session id. */
  sessionStreams?: () => Record<string, SessionStreamFixture>;
  /** Snapshots replayed by the mock EventSource, keyed by project scope. */
  projectStreams?: (options?: Readonly<MockApiOptions>) => Record<string, ProjectSnapshot>;
  /** Additional streams, keyed by exact request path. */
  eventStreams?: (options: Readonly<MockApiOptions>) => Record<string, readonly StreamFrame[]>;
}
