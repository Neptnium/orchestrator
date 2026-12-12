import {
  AttachmentRefSchema,
  DriverInfoSchema,
  ProjectSchema,
  SessionDetailSchema,
  queuedPrompts,
  defaultProjectColor,
  projectInitial,
  sessionSlug,
  workerBranchName,
  type AgentDriverId,
  type AgentEffort,
  type ApiError,
  type CommandAccepted,
  type DriverInfo,
  type EventsPage,
  type Project,
  type SessionDetail,
  type SessionEvent,
} from '@app/protocol';
import { account } from './account.ts';
import { emptyProject, statesProject } from './board.ts';
import { composerSessions } from './composer.ts';
import { FIXTURE_NOW, fixtureId } from './ids.ts';
import { project, projectRecord } from './project.ts';
import { archivedWorkers, board, sessionDetail, sessionEvents, workers } from './sessions.ts';
import { workspaceResponse } from './workspace.ts';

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
 * Parsed, so `isDefault`, `supportedEfforts` and `modelsSource` take their
 * defaults where left out.
 */
export const drivers: DriverInfo[] = DriverInfoSchema.array().parse([
  {
    id: 'fake',
    available: true,
    reason: null,
    models: [{ id: 'scripted', label: 'Scripted', isDefault: true }],
  },
  {
    id: 'claude-code',
    available: true,
    reason: null,
    models: [
      { id: 'fable-5.2', label: 'Fable 5.2', supportedEfforts: EFFORTS },
      { id: 'opus-5.5', label: 'Opus 5.5', isDefault: true, supportedEfforts: EFFORTS },
      { id: 'opus-5.5-1m', label: 'Opus 5.5 (1M context)', supportedEfforts: EFFORTS },
      { id: 'sonnet-5.5', label: 'Sonnet 5.5', supportedEfforts: EFFORTS },
    ],
  },
  {
    id: 'codex',
    available: true,
    reason: null,
    models: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', isDefault: true, supportedEfforts: EFFORTS },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', supportedEfforts: EFFORTS },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', supportedEfforts: EFFORTS },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', supportedEfforts: EFFORTS },
    ],
    modelsSource: 'reported',
  },
]);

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
 * What `POST /api/attachments` answers, whatever the bytes: the mock keeps no
 * state and does not read the upload.
 */
export const uploadedAttachment = AttachmentRefSchema.parse({
  id: fixtureId(6, 2),
  name: 'capture-uart.txt',
  mediaType: 'text/plain',
  size: 2_048,
  sha256: '5f2b9c0e1d3a4b6c8e7f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d',
});

/** Id given to the session `POST /api/sessions` creates. */
export const CREATED_SESSION_ID = fixtureId(2, 100);

/** Id given to the project `POST /api/projects` creates. */
export const CREATED_PROJECT_ID = fixtureId(5, 100);

/**
 * Reads a request body as an object of unknown fields.
 *
 * @param body - Decoded JSON body.
 * @returns Its fields, or an empty object.
 */
function fields(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

/**
 * What `POST /api/sessions` answers: a new session, starting, with its
 * sandbox being provisioned. In the cctf-2 project a worker gets its branch
 * (`ao/<slug>/root`) and the project's repository, as on the server. The
 * mock keeps no state: the new id is not known to the other routes.
 *
 * @param body - Request body (`name`, `repoUrl`, `driver`, `projectId`, `role`, `title`).
 * @returns The new session, parsed (schema defaults applied).
 */
export function createdSession(body: unknown): SessionDetail {
  const input = fields(body);
  const driver: AgentDriverId =
    input.driver === 'claude-code' || input.driver === 'codex' ? input.driver : 'fake';
  const name = typeof input.name === 'string' ? input.name.trim() : 'New session';
  const inProject = input.projectId === project.id;
  const role = input.role === 'orchestrator' || input.role === 'reviewer' ? input.role : 'worker';
  return SessionDetailSchema.parse({
    id: CREATED_SESSION_ID,
    name,
    status: 'provisioning',
    driver,
    repoUrl: inProject ? project.repoUrl : typeof input.repoUrl === 'string' ? input.repoUrl : null,
    projectId: inProject ? project.id : null,
    role,
    title: typeof input.title === 'string' ? input.title.trim() : null,
    branch:
      inProject && role === 'worker'
        ? workerBranchName(project.branchPrefix, sessionSlug(name))
        : null,
    sandboxId: fixtureId(3, 100),
    lastSeq: 1,
    createdAt: FIXTURE_NOW,
    updatedAt: FIXTURE_NOW,
    activity: 'starting',
    lastActivityAt: FIXTURE_NOW,
    sandbox: {
      id: fixtureId(3, 100),
      status: 'provisioning',
      provider: 'docker',
      providerRef: null,
      runnerConnected: false,
      statusReason: null,
      createdAt: FIXTURE_NOW,
      updatedAt: FIXTURE_NOW,
    },
  });
}

/**
 * What `POST /api/projects` answers: the new project, with the server's
 * defaults (`main`, `orch`, the colour and initial of its name).
 *
 * @param body - Request body (`name`, `repoUrl`, optional settings).
 * @returns The new project, parsed.
 */
export function createdProject(body: unknown): Project {
  const input = fields(body);
  const name = typeof input.name === 'string' ? input.name.trim() : 'New project';
  return ProjectSchema.parse({
    id: CREATED_PROJECT_ID,
    name,
    repoUrl: typeof input.repoUrl === 'string' ? input.repoUrl : project.repoUrl,
    defaultBranch: typeof input.defaultBranch === 'string' ? input.defaultBranch : 'main',
    branchPrefix: typeof input.branchPrefix === 'string' ? input.branchPrefix : 'orch',
    color: typeof input.color === 'string' ? input.color : defaultProjectColor(name),
    initial: typeof input.initial === 'string' ? input.initial : projectInitial(name),
    createdAt: FIXTURE_NOW,
    updatedAt: FIXTURE_NOW,
  });
}

/**
 * What `PATCH /api/sessions/:id` answers: the session with the request's
 * title, pin and archive changes (nothing is stored).
 *
 * @param detail - The session.
 * @param body - Request body (`title`, `pinned`, `archived`).
 * @returns The updated session.
 */
function patchedSession(detail: SessionDetail, body: unknown): SessionDetail {
  const input = fields(body);
  const next = { ...detail, updatedAt: FIXTURE_NOW };
  if (input.title === null || typeof input.title === 'string') next.title = input.title;
  if (typeof input.pinned === 'boolean') next.pinnedAt = input.pinned ? FIXTURE_NOW : null;
  if (typeof input.archived === 'boolean') next.archivedAt = input.archived ? FIXTURE_NOW : null;
  return SessionDetailSchema.parse(next);
}

/**
 * What `PATCH /api/projects/:id` answers for cctf-2: the project with the
 * request's changes (nothing is stored; the repository never changes).
 *
 * @param body - Request body.
 * @returns The updated project.
 */
function patchedProject(body: unknown): Project {
  const { repoUrl: _repoUrl, archived, ...changes } = fields(body);
  const next: Record<string, unknown> = { ...projectRecord(), ...changes, updatedAt: FIXTURE_NOW };
  if (typeof archived === 'boolean') next.archivedAt = archived ? FIXTURE_NOW : null;
  return ProjectSchema.parse(next);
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
  const fixture = [...workers, ...archivedWorkers].find(
    (candidate) => candidate.summary.id === sessionId,
  );
  if (fixture === undefined) {
    const composer = composerSessions.find((candidate) => candidate.detail.id === sessionId);
    return composer === undefined ? undefined : { ...composer, events: [...composer.events] };
  }
  return { detail: sessionDetail(fixture), events: sessionEvents(fixture) };
}

/**
 * Answers a REST request from the fixtures, like `@app/server` would.
 *
 * @remarks
 * Mutations (create, update, prompts, permissions, cancel, stop, delete,
 * config, cancelling a queued prompt, uploads) are accepted and change
 * nothing: screenshots show a fixed state. The session and project streams
 * are not served here (see {@link sessionStreams} and `projectStreams`).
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
  if (method === 'POST' && pathname === '/api/attachments') return json(201, uploadedAttachment);
  if (method === 'GET' && pathname === '/api/projects') return json(200, [projectRecord()]);
  if (method === 'POST' && pathname === '/api/projects') {
    return json(201, createdProject(request.body));
  }
  if (method === 'GET' && pathname === `/api/projects/${project.id}`) {
    return json(200, projectRecord());
  }
  // The board's fixture projects (empty, every card state): reachable by id, not listed.
  const boardProject = [emptyProject, statesProject].find(
    (candidate) => pathname === `/api/projects/${candidate.id}`,
  );
  if (method === 'GET' && boardProject !== undefined) return json(200, boardProject);
  if (method === 'PATCH' && pathname === `/api/projects/${project.id}`) {
    return json(200, patchedProject(request.body));
  }
  if (method === 'GET' && pathname === `/api/projects/${project.id}/board`) return json(200, board);
  if (method === 'POST' && pathname === '/api/sessions') {
    return json(201, createdSession(request.body));
  }
  if (method === 'GET' && pathname === '/api/sessions') {
    // `projectId` is a project id or `none` (project-less sessions); newest first.
    const scope = searchParams.get('projectId');
    const archived = searchParams.get('archived') === 'true';
    const summaries = (archived ? archivedWorkers : workers)
      .map((fixture) => fixture.summary)
      .filter((summary) => scope === null || (summary.projectId ?? 'none') === scope)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return json(200, summaries);
  }

  const match = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(pathname);
  const session = match?.[1] === undefined ? undefined : findSession(decodeURIComponent(match[1]));
  if (match === null) return error(404, 'Not Found', `No route ${method} ${pathname}`);
  if (session === undefined) return error(404, 'Not Found', 'Session not found');
  const suffix = match[2] ?? '';

  if (method === 'GET' && suffix === '') return json(200, session.detail);
  if (method === 'PATCH' && suffix === '') {
    return json(200, patchedSession(session.detail, request.body));
  }
  const workspaceRoute = /^\/workspace\/(tree|file|git)$/.exec(suffix)?.[1];
  if (method === 'GET' && workspaceRoute !== undefined) {
    return workspaceResponse(session.detail, workspaceRoute, searchParams);
  }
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
  if (method === 'POST' && suffix === '/config') {
    const accepted: CommandAccepted = { commandId: fixtureId(4, 97) };
    return json(202, accepted);
  }
  if (method === 'DELETE' && suffix.startsWith('/prompts/')) {
    // Like the server: 409 when the event log shows the prompt is not queued.
    const commandId = decodeURIComponent(suffix.slice('/prompts/'.length));
    if (!queuedPrompts(session.events).some((prompt) => prompt.commandId === commandId)) {
      return error(409, 'Conflict', 'Prompt is not queued');
    }
    const accepted: CommandAccepted = { commandId: fixtureId(4, 96) };
    return json(202, accepted);
  }
  if (method === 'POST' && suffix.startsWith('/permissions/')) {
    const accepted: CommandAccepted = { commandId: fixtureId(4, 98) };
    return json(202, accepted);
  }
  if (method === 'POST' && suffix === '/stop') {
    return json(202, { ...session.detail, status: 'stopping', activity: 'stopping' });
  }
  if (method === 'DELETE' && suffix === '') {
    // Like the server: only a session that has ended can be deleted.
    if (!['stopped', 'crashed', 'failed'].includes(session.detail.status)) {
      return error(409, 'Conflict', 'Stop the session before deleting it');
    }
    return { status: 204, contentType: 'text/plain', body: '' };
  }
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
 * Streams of every fixture session (SPEC's workers, the archived one and
 * the composer's sessions), keyed by session id, for the harness's
 * `EventSource` stand-in (Playwright can fulfil a request but cannot keep a
 * response open, so a real SSE stream would end and reconnect).
 *
 * @returns The streams.
 */
export function sessionStreams(): Record<string, SessionStreamFixture> {
  const entries: [string, SessionStreamFixture][] = [
    ...[...workers, ...archivedWorkers].map((fixture): [string, SessionStreamFixture] => [
      fixture.summary.id,
      { status: sessionDetail(fixture), events: sessionEvents(fixture) },
    ]),
    ...composerSessions.map((fixture): [string, SessionStreamFixture] => [
      fixture.detail.id,
      { status: fixture.detail, events: [...fixture.events] },
    ]),
  ];
  return Object.fromEntries(entries);
}
