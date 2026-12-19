import {
  CommandAcceptedSchema,
  ResourceRequestSchema,
  type ResourceRequest,
  type ResourceDecision,
  ContinuationSchema,
  HandoffReceiverSchema,
  HandoffRequestSchema,
  CurrentHandoffSchema,
  type AcceptHandoff,
  type ContinueSessionRequest,
  type TransferSessionRequest,
  DriverInfoSchema,
  SessionDetailSchema,
  SessionPersonSchema,
  type SessionPerson,
  SessionSummarySchema,
  type CommandAccepted,
  type CreateSessionRequest,
  type DriverInfo,
  type SessionDetail,
  type SessionSummary,
} from '@app/protocol';
import { updateSession } from '../projects/api';
import { apiJson, apiVoid } from '../../lib/http';

/*
 * Session routes of the REST API (see docs/protocol.md, "REST API").
 * Responses are validated with the protocol schemas.
 */

/** Schema of `GET /api/sessions`. */
const SessionListSchema = SessionSummarySchema.array();

/** Schema of `GET /api/drivers`. */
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
 * `GET /api/sessions`: the user's sessions.
 *
 * @param organizationId - The selected organization, null for personal sessions only.
 * @returns Session summaries.
 * @throws ApiRequestError when the request fails.
 */
export function fetchSessions(organizationId?: string | null): Promise<SessionSummary[]> {
  const params = new URLSearchParams();
  if (organizationId !== undefined && organizationId !== null) params.set('mine', 'true');
  if (organizationId === null) params.set('projectId', 'none');
  else if (organizationId !== undefined) params.set('organizationId', organizationId);
  const query = params.toString();
  return apiJson('GET', `/api/sessions${query ? `?${query}` : ''}`, SessionListSchema);
}

/**
 * `GET /api/drivers`: agent drivers and whether this server can use them.
 *
 * @param projectId - Optional project whose policies apply to the catalog.
 * @param accountId - Optional account whose model catalog is requested.
 * @param organizationId - Organization in which a project-less caller is choosing an account.
 * @returns One entry per driver.
 * @throws ApiRequestError when the request fails.
 */
export function fetchDrivers(
  projectId?: string | null,
  accountId?: string,
  organizationId?: string | null,
): Promise<DriverInfo[]> {
  const query = new URLSearchParams();
  if (accountId !== undefined) query.set('accountId', accountId);
  if (projectId == null && organizationId != null) query.set('organizationId', organizationId);
  const base = projectId == null ? '/api/drivers' : `/api/projects/${projectId}/drivers`;
  const path = query.size === 0 ? base : `${base}?${query.toString()}`;
  return apiJson('GET', path, DriverListSchema);
}

/**
 * `POST /api/sessions`: creates a session and its sandbox.
 *
 * @param request - Name, optional repository URL, driver.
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
 * Updates the session's displayed title.
 * @param sessionId - Session to rename.
 * @param title - Validated, non-empty title.
 * @returns The updated session detail.
 */
export function renameSession(sessionId: string, title: string): Promise<SessionDetail> {
  return updateSession(sessionId, { title });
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

/** Handoff routes relative to their source session. */
export const sessionHandoffApi = {
  receivers: (sessionId: string) =>
    apiJson('GET', sessionPath(sessionId, '/handoff/receivers'), HandoffReceiverSchema.array()),
  transfer: (sessionId: string, input: TransferSessionRequest) =>
    apiJson('POST', sessionPath(sessionId, '/handoff/transfer'), HandoffRequestSchema, input),
  request: async (sessionId: string) =>
    (await apiJson('GET', sessionPath(sessionId, '/handoff/request'), CurrentHandoffSchema))
      .request,
  resolve: (sessionId: string, action: 'accept' | 'decline' | 'cancel', input: AcceptHandoff) =>
    apiJson('POST', sessionPath(sessionId, `/handoff/${action}`), HandoffRequestSchema, input),
  continuation: (sessionId: string) =>
    apiJson('GET', sessionPath(sessionId, '/handoff/continuation'), ContinuationSchema.nullable()),
  requestNote: (sessionId: string) =>
    apiJson('POST', sessionPath(sessionId, '/handoff/continuation'), ContinuationSchema),
  continue: (sessionId: string, input: ContinueSessionRequest) =>
    apiJson(
      'POST',
      sessionPath(sessionId, '/handoff/continuation/start'),
      ContinuationSchema,
      input,
    ),
};

/**
 * Updates the selected gateway credential for an idle session.
 * @param sessionId - Session ID.
 * @param accountId - New account.
 * @returns The updated session.
 */
export function selectSessionAccount(sessionId: string, accountId: string): Promise<SessionDetail> {
  return apiJson('PUT', sessionPath(sessionId, '/agent-account'), SessionDetailSchema, {
    accountId,
  });
}

/**
 * Records the session owner's resource request decision.
 * @param sessionId - Session that requested the change.
 * @param requestId - Request to decide.
 * @param decision - Approval or denial.
 * @returns The request after the decision.
 */
export function answerResourceRequest(
  sessionId: string,
  requestId: string,
  decision: ResourceDecision['decision'],
): Promise<ResourceRequest> {
  return apiJson(
    'POST',
    sessionPath(sessionId, `/resource-requests/${encodeURIComponent(requestId)}`),
    ResourceRequestSchema,
    { decision },
  );
}

/**
 * Searches project readers eligible for a session invitation.
 * @param sessionId - Session id.
 * @param search - Text to match.
 * @param signal - Request cancellation signal.
 * @returns Matching people.
 */
export function fetchCollaboratorCandidates(
  sessionId: string,
  search: string,
  signal?: AbortSignal,
): Promise<SessionPerson[]> {
  const query = new URLSearchParams({ q: search });
  return apiJson(
    'GET',
    sessionPath(sessionId, `/collaborators/candidates?${query}`),
    SessionPersonSchema.array(),
    undefined,
    signal,
  );
}

/**
 * Changes an invitation on a session.
 * @param sessionId - Session id.
 * @param userId - Collaborator account id.
 * @param add - Whether to add the invitation.
 * @returns Once the invitation changes.
 */
export function changeCollaborator(sessionId: string, userId: string, add: boolean): Promise<void> {
  const path = sessionPath(sessionId, '/collaborators');
  return add
    ? apiVoid('POST', path, { userId })
    : apiVoid('DELETE', `${path}/${encodeURIComponent(userId)}`);
}
