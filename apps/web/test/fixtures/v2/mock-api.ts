import type {
  AgentEffort,
  ApiError,
  CommandAccepted,
  DriverInfo,
  EventsPage,
  SessionDetail,
  SessionEvent,
} from '@app/protocol';
import { account } from './account.ts';
import { fixtureId } from './ids.ts';
import { project, projectRecord } from './project.ts';
import { sessionDetail, sessionEvents, workers } from './sessions.ts';

/*
 * The REST API of @app/server, answered from the V2 fixtures. Pure functions:
 * the screenshot harness wires them to Playwright's request interception, and
 * the unit tests check every answer against the protocol schemas.
 */

/** A request the mock answers. */
export interface MockRequest {
  /** HTTP method, upper case. */
  method: string;
  /** URL path, starting with `/api/`. */
  pathname: string;
  /** Query string parameters. */
  searchParams: URLSearchParams;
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

/** Options of {@link mockApiResponse}. */
export interface MockApiOptions {
  /** Whether the user is logged in; false makes every route but login answer 401. */
  authenticated: boolean;
}

/** Effort levels of the sample models (SPEC.md's picker: Default, Low … Xhigh). */
const EFFORTS: AgentEffort[] = ['low', 'medium', 'high', 'xhigh'];

/**
 * Drivers `GET /api/drivers` reports: every driver available, with the
 * models of SPEC.md's model picker (sample names, not real model ids).
 */
export const drivers: DriverInfo[] = [
  {
    id: 'fake',
    available: true,
    reason: null,
    models: [{ id: 'scripted', label: 'Scripted', isDefault: true, supportedEfforts: [] }],
    modelsSource: 'static',
  },
  {
    id: 'claude-code',
    available: true,
    reason: null,
    models: [
      { id: 'fable-5.2', label: 'Fable 5.2', isDefault: false, supportedEfforts: EFFORTS },
      { id: 'opus-5.5', label: 'Opus 5.5', isDefault: true, supportedEfforts: EFFORTS },
      {
        id: 'opus-5.5-1m',
        label: 'Opus 5.5 (1M context)',
        isDefault: false,
        supportedEfforts: EFFORTS,
      },
      { id: 'sonnet-5.5', label: 'Sonnet 5.5', isDefault: false, supportedEfforts: EFFORTS },
    ],
    modelsSource: 'static',
  },
  {
    id: 'codex',
    available: true,
    reason: null,
    models: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', isDefault: true, supportedEfforts: EFFORTS },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: false, supportedEfforts: EFFORTS },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', isDefault: false, supportedEfforts: EFFORTS },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', isDefault: false, supportedEfforts: EFFORTS },
    ],
    modelsSource: 'reported',
  },
];

/**
 * A JSON answer.
 *
 * @param status - HTTP status.
 * @param value - Body, serialised as JSON.
 * @returns The response.
 */
function json(status: number, value: unknown): MockResponse {
  return { status, contentType: 'application/json', body: JSON.stringify(value) };
}

/**
 * An error answer shaped like the server's (`ApiErrorSchema`).
 *
 * @param status - HTTP status.
 * @param reason - Reason phrase.
 * @param message - Message.
 * @returns The response.
 */
function error(status: number, reason: string, message: string): MockResponse {
  const body: ApiError = { statusCode: status, error: reason, message };
  return json(status, body);
}

/**
 * Finds the detail and events of a session id.
 *
 * @param sessionId - Session id from the URL.
 * @returns Detail and events, or undefined for an unknown id.
 */
function findSession(
  sessionId: string,
): { detail: SessionDetail; events: SessionEvent[] } | undefined {
  const fixture = workers.find((candidate) => candidate.summary.id === sessionId);
  if (fixture === undefined) return undefined;
  return { detail: sessionDetail(fixture), events: sessionEvents(fixture) };
}

/**
 * Answers a REST request from the fixtures, like `@app/server` would.
 *
 * @remarks
 * Mutations (prompts, permissions, cancel, stop) are accepted and change
 * nothing: screenshots show a fixed state. The SSE streams are not served
 * here (see {@link sessionStreams}); neither are the board and the project
 * stream yet (the board needs `buildBoard`, a runtime protocol import the
 * harness cannot load: add it with the board screen).
 *
 * @param request - Method, path and query.
 * @param options - Whether the user is logged in.
 * @returns The response.
 */
export function mockApiResponse(request: MockRequest, options: MockApiOptions): MockResponse {
  const { method, pathname, searchParams } = request;
  if (method === 'POST' && pathname === '/api/auth/login') return json(200, account);
  if (method === 'POST' && pathname === '/api/auth/logout') {
    return { status: 204, contentType: 'text/plain', body: '' };
  }
  if (!options.authenticated) return error(401, 'Unauthorized', 'Not logged in');

  if (method === 'GET' && pathname === '/api/auth/me') return json(200, account);
  if (method === 'GET' && pathname === '/api/drivers') return json(200, drivers);
  if (method === 'GET' && pathname === '/api/projects') return json(200, [projectRecord()]);
  if (method === 'GET' && pathname === `/api/projects/${project.id}`) {
    return json(200, projectRecord());
  }
  if (method === 'GET' && pathname === '/api/sessions') {
    // `projectId` is a project id or `none` (project-less sessions); none archived.
    const scope = searchParams.get('projectId');
    const archived = searchParams.get('archived') === 'true';
    const summaries = workers
      .map((fixture) => fixture.summary)
      .filter((summary) => scope === null || (summary.projectId ?? 'none') === scope)
      .filter(() => !archived);
    return json(200, summaries);
  }

  const match = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(pathname);
  const session = match?.[1] === undefined ? undefined : findSession(decodeURIComponent(match[1]));
  if (match === null) return error(404, 'Not Found', `No route ${method} ${pathname}`);
  if (session === undefined) return error(404, 'Not Found', 'Session not found');
  const suffix = match[2] ?? '';

  if (method === 'GET' && suffix === '') return json(200, session.detail);
  if (method === 'GET' && suffix === '/events') {
    const after = Number(searchParams.get('after') ?? '0');
    const limit = Number(searchParams.get('limit') ?? '500');
    const rest = session.events.filter((event) => event.seq > after);
    const events = rest.slice(0, limit);
    const page: EventsPage = {
      events,
      nextAfter: events.at(-1)?.seq ?? after,
      hasMore: rest.length > events.length,
    };
    return json(200, page);
  }
  if (method === 'POST' && ['/prompts', '/cancel'].includes(suffix)) {
    const accepted: CommandAccepted = { commandId: fixtureId(4, 99) };
    return json(202, accepted);
  }
  if (method === 'POST' && suffix.startsWith('/permissions/')) {
    const accepted: CommandAccepted = { commandId: fixtureId(4, 98) };
    return json(202, accepted);
  }
  if (method === 'POST' && suffix === '/stop') return json(202, session.detail);
  return error(404, 'Not Found', `No route ${method} ${pathname}`);
}

/** What the stream of one session replays: a status snapshot, then every event. */
export interface SessionStreamFixture {
  /** The `status` frame (a session detail). */
  status: SessionDetail;
  /** The `session-event` frames, in seq order. */
  events: SessionEvent[];
}

/**
 * Streams of every fixture session, keyed by session id, for the harness's
 * `EventSource` stand-in (Playwright can fulfil a request but cannot keep a
 * response open, so a real SSE stream would end and reconnect).
 *
 * @returns The streams.
 */
export function sessionStreams(): Record<string, SessionStreamFixture> {
  return Object.fromEntries(
    workers.map((fixture) => [
      fixture.summary.id,
      { status: sessionDetail(fixture), events: sessionEvents(fixture) },
    ]),
  );
}
