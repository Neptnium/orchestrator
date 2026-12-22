import {
  ClearOrchestratorRequestSchema,
  normalizeAgentOptions,
  OrchestratorHomeSchema,
  OrchestratorArchiveSchema,
  type OrchestratorArchive,
  SessionAgentChoiceSchema,
  SessionSummarySchema,
  type AgentOptions,
  type OrchestratorHome,
  type SessionAgentChoice,
  type SessionSummary,
} from '@app/protocol';
import { ApiRequestError, apiJson } from '../../lib/http';

/*
 * REST calls of the orchestrator views (docs/protocol.md "Orchestrator
 * agent", "Home"). Responses are parsed with the protocol's schemas.
 */

/**
 * Path of a project's orchestrator home.
 *
 * @param projectId - Project id.
 * @returns `/api/projects/:id/orchestrator`.
 */
function homePath(projectId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/orchestrator`;
}

/**
 * `GET /api/projects/:id/orchestrator`: the project's orchestrator session,
 * or null, and the home's suggestions. Starts nothing.
 *
 * @param projectId - Project id.
 * @returns The home.
 * @throws ApiRequestError when the request fails (404 on a server without
 *   the orchestrator, or for an unknown project).
 */
export function fetchOrchestratorHome(projectId: string): Promise<OrchestratorHome> {
  return apiJson('GET', homePath(projectId), OrchestratorHomeSchema);
}

/**
 * Reserves the project's conversation on first open.
 * @param projectId - Project id.
 * @returns The home with its current conversation.
 */
export function openOrchestrator(projectId: string): Promise<OrchestratorHome> {
  return apiJson('POST', `${homePath(projectId)}/open`, OrchestratorHomeSchema, {});
}

/**
 * Archives the confirmed conversation and returns a fresh one.
 * @param projectId - Project id.
 * @param sessionId - Conversation the owner confirmed clearing.
 * @returns The new home.
 */
export function clearOrchestrator(projectId: string, sessionId: string): Promise<OrchestratorHome> {
  const body = ClearOrchestratorRequestSchema.parse({ sessionId });
  return apiJson('POST', `${homePath(projectId)}/clear`, OrchestratorHomeSchema, body);
}

/**
 * Starts or restarts the project's current orchestrator conversation.
 *
 * @remarks
 * Sends only the fields of `choice`: the server resolves an absent one
 * from the project's orchestrator agent when it creates the session
 * (`chosenAgentFields`, `resolveSessionAgent`).
 *
 * @param projectId - Project id.
 * @param choice - Agent fields chosen for the first start.
 * @param sessionId - Expected conversation id, when known.
 * @param agentOptions - Agent options chosen for the first start (fast mode,
 *   Ultracode, auto-compact window); sent only when one is on.
 * @returns The home, whose `session` is set.
 * @throws ZodError when the settings are invalid; ApiRequestError when the
 *   request fails, or when the answer has no session (status 0).
 */
export async function ensureOrchestrator(
  projectId: string,
  choice: SessionAgentChoice,
  sessionId?: string,
  agentOptions?: AgentOptions,
): Promise<OrchestratorHome & { session: SessionSummary }> {
  const options = normalizeAgentOptions(agentOptions);
  const body = {
    ...SessionAgentChoiceSchema.parse(choice),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(Object.keys(options).length === 0 ? {} : { agentOptions: options }),
  };
  const home = await apiJson('POST', homePath(projectId), OrchestratorHomeSchema, body);
  const { session } = home;
  if (session === null) {
    throw new ApiRequestError('The server did not return the orchestrator session', 0);
  }
  return { ...home, session };
}

/**
 * Fetches archived conversation links for the project owner.
 * @param projectId - Project id.
 * @returns The archived conversations.
 */
export function fetchOrchestratorArchive(projectId: string): Promise<OrchestratorArchive> {
  return apiJson('GET', `${homePath(projectId)}/archive`, OrchestratorArchiveSchema);
}

/**
 * `GET /api/sessions/:id` for a worker the project stream no longer lists
 * (archived, deleted, or older than the sessions the stream lists).
 *
 * @param sessionId - The worker session.
 * @returns The session, or null when the server answers 404.
 * @throws ApiRequestError on any other failure.
 */
export async function fetchWorkerSession(sessionId: string): Promise<SessionSummary | null> {
  try {
    return await apiJson(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      SessionSummarySchema,
    );
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Tells whether an error is the server's 404: no orchestrator route (a
 * server without the feature) or no such project.
 *
 * @param error - Any thrown value.
 * @returns True for an {@link ApiRequestError} with status 404.
 */
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 404;
}
