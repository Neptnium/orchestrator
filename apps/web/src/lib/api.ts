import {
  DriverInfoSchema,
  type DriverInfo,
  CommandAcceptedSchema,
  MeSchema,
  SessionDetailSchema,
  SessionSummarySchema,
  type CommandAccepted,
  type CreateSessionRequest,
  type LoginRequest,
  type Me,
  type SessionDetail,
  type SessionSummary,
} from '@app/protocol';
import { apiJson, apiVoid } from './http';

/*
 * One function per REST route the app uses (see docs/protocol.md, "REST API").
 * Responses are validated with the protocol schemas.
 */

/** Schema of `GET /api/sessions`. */
const SessionListSchema = SessionSummarySchema.array();
const DriverListSchema = DriverInfoSchema.array();

/**
 * Builds the path of a session sub-resource.
 *
 * @param sessionId - Session id.
 * @param suffix - Path after the session id, starting with `/`, or empty.
 * @returns The path.
 */
function sessionPath(sessionId: string, suffix = ''): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

/**
 * `GET /api/auth/me`: the logged-in user.
 *
 * @returns The user.
 * @throws ApiRequestError with status 401 when not logged in.
 */
export function fetchMe(): Promise<Me> {
  return apiJson('GET', '/api/auth/me', MeSchema);
}

/**
 * `POST /api/auth/login`: logs in; the server sets an HTTP-only cookie.
 *
 * @param credentials - Email and password.
 * @returns The user.
 * @throws ApiRequestError with status 401 on bad credentials.
 */
export function login(credentials: LoginRequest): Promise<Me> {
  return apiJson('POST', '/api/auth/login', MeSchema, credentials);
}

/**
 * `POST /api/auth/logout`: clears the session cookie.
 *
 * @returns Resolves once logged out.
 * @throws ApiRequestError when the request fails.
 */
export function logout(): Promise<void> {
  return apiVoid('POST', '/api/auth/logout');
}

/**
 * `GET /api/sessions`: the user's sessions.
 *
 * @returns Session summaries.
 * @throws ApiRequestError when the request fails.
 */
export function fetchSessions(): Promise<SessionSummary[]> {
  return apiJson('GET', '/api/sessions', SessionListSchema);
}

/**
 * `GET /api/drivers`: agent drivers and whether this server can use them.
 *
 * @returns One entry per driver.
 * @throws ApiRequestError when the request fails.
 */
export function fetchDrivers(): Promise<DriverInfo[]> {
  return apiJson('GET', '/api/drivers', DriverListSchema);
}

/**
 * `POST /api/sessions`: creates a session and its sandbox.
 *
 * @param request - Name, optional repository URL.
 * @returns The new session.
 * @throws ApiRequestError when the request fails.
 */
export function createSession(request: CreateSessionRequest): Promise<SessionDetail> {
  return apiJson('POST', '/api/sessions', SessionDetailSchema, request);
}

/**
 * `GET /api/sessions/:id`: a session with its sandbox.
 *
 * @param sessionId - Session id.
 * @returns The session.
 * @throws ApiRequestError with status 404 when the session does not exist.
 */
export function fetchSession(sessionId: string): Promise<SessionDetail> {
  return apiJson('GET', sessionPath(sessionId), SessionDetailSchema);
}

/**
 * `POST /api/sessions/:id/prompts`: queues a prompt for the agent.
 *
 * @param sessionId - Session id.
 * @param text - Prompt text.
 * @returns The id of the queued command (echoed by the `user.message` event).
 * @throws ApiRequestError when the request fails.
 */
export function sendPrompt(sessionId: string, text: string): Promise<CommandAccepted> {
  return apiJson('POST', sessionPath(sessionId, '/prompts'), CommandAcceptedSchema, { text });
}

/**
 * `POST /api/sessions/:id/permissions/:requestId`: answers a permission request.
 *
 * @param sessionId - Session id.
 * @param requestId - Request id from `permission.requested`.
 * @param decision - Allow or deny.
 * @returns The id of the queued command.
 * @throws ApiRequestError when the request fails.
 */
export function answerPermission(
  sessionId: string,
  requestId: string,
  decision: 'allow' | 'deny',
): Promise<CommandAccepted> {
  const path = sessionPath(sessionId, `/permissions/${encodeURIComponent(requestId)}`);
  return apiJson('POST', path, CommandAcceptedSchema, { decision });
}

/**
 * `POST /api/sessions/:id/cancel`: cancels the running turn.
 *
 * @param sessionId - Session id.
 * @returns The id of the queued command.
 * @throws ApiRequestError when the request fails.
 */
export function cancelTurn(sessionId: string): Promise<CommandAccepted> {
  return apiJson('POST', sessionPath(sessionId, '/cancel'), CommandAcceptedSchema);
}

/**
 * `POST /api/sessions/:id/stop`: stops the session and its sandbox.
 *
 * @param sessionId - Session id.
 * @returns The session, now `stopping`.
 * @throws ApiRequestError when the request fails.
 */
export function stopSession(sessionId: string): Promise<SessionDetail> {
  return apiJson('POST', sessionPath(sessionId, '/stop'), SessionDetailSchema);
}

/**
 * `DELETE /api/sessions/:id`: deletes a terminal session and its volume.
 *
 * @param sessionId - Session id.
 * @returns Resolves once deleted.
 * @throws ApiRequestError when the request fails (409 if not terminal).
 */
export function deleteSession(sessionId: string): Promise<void> {
  return apiVoid('DELETE', sessionPath(sessionId));
}

/**
 * Path of the session's SSE stream (`GET /api/sessions/:id/stream`).
 *
 * @param sessionId - Session id.
 * @param after - Replay events with a greater seq; 0 replays everything.
 * @returns The path, with `?after=` when `after` is positive.
 */
export function sessionStreamPath(sessionId: string, after = 0): string {
  return sessionPath(sessionId, after > 0 ? `/stream?after=${after}` : '/stream');
}
