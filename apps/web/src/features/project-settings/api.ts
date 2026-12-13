import {
  AgentSettingsApiErrorSchema,
  CueApiErrorSchema,
  CueListSchema,
  CueRunAcceptedSchema,
  CueSchema,
  EnvironmentApiErrorSchema,
  EnvironmentVariableListSchema,
  EnvironmentVariableSchema,
  ProjectSchema,
  OrganizationSecretListSchema,
  type AgentSettingProblem,
  type CreateCueRequest,
  type Cue,
  type CueErrorCode,
  type CueRunAccepted,
  type EnvVarEntry,
  type EnvironmentErrorCode,
  type EnvironmentVariable,
  type Project,
  type PutSecretVariable,
  type UpdateCueRequest,
  type UpdateProjectRequest,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid } from '../../lib/http';

/*
 * REST routes of the project settings modal (docs/protocol.md "Project
 * settings"): the project's own fields and settings, its environment
 * variables and its cues. Responses are validated with the protocol
 * schemas. An environment value is only ever a request body here: no
 * function returns one, and none is logged.
 */

/**
 * Builds the path of a project sub-resource.
 *
 * @param projectId - Project id.
 * @param suffix - Path after the id, starting with `/`, or empty.
 * @returns The path.
 */
function projectPath(projectId: string, suffix = ''): string {
  return `/api/projects/${encodeURIComponent(projectId)}${suffix}`;
}

/**
 * `PATCH /api/projects/:id`: changes the project's fields or settings.
 *
 * @param projectId - Project id.
 * @param request - What to change, at least one field.
 * @returns The project as the server stored it.
 * @throws ApiRequestError when the request fails (422 `AgentSettingsApiError`
 *   for an agent the catalog refuses, 400 when invalid).
 */
export function patchProject(projectId: string, request: UpdateProjectRequest): Promise<Project> {
  return apiJson('PATCH', projectPath(projectId), ProjectSchema, request);
}

/**
 * `GET /api/projects/:id/environment`: the variables, by name, without values.
 *
 * @param projectId - Project id.
 * @returns The variables.
 * @throws ApiRequestError when the request fails (404 on a server without the route).
 */
export function fetchEnvironment(projectId: string): Promise<EnvironmentVariable[]> {
  return apiJson('GET', projectPath(projectId, '/environment'), EnvironmentVariableListSchema);
}

/**
 * Lists shared variables in the project's organization.
 *
 * @param projectId - The project UUID.
 * @returns The inherited variable summaries.
 */
export function fetchInheritedEnvironment(projectId: string): Promise<EnvironmentVariable[]> {
  return apiJson(
    'GET',
    projectPath(projectId, '/environment/inherited'),
    OrganizationSecretListSchema,
  );
}

/**
 * `PUT /api/projects/:id/environment/:name`: creates a variable or replaces
 * its value.
 *
 * @param projectId - Project id.
 * @param name - Variable name.
 * @param input - A write-only value or external reference.
 * @returns The variable, without its value.
 * @throws ApiRequestError when the request fails (409 `EnvironmentApiError`
 *   past the limits, 400 for a refused name or value).
 */
export function putEnvironmentVariable(
  projectId: string,
  name: string,
  input: PutSecretVariable,
): Promise<EnvironmentVariable> {
  return apiJson(
    'PUT',
    projectPath(projectId, `/environment/${encodeURIComponent(name)}`),
    EnvironmentVariableSchema,
    input,
  );
}

/**
 * `POST /api/projects/:id/environment/import`: creates or replaces several
 * variables at once ("Paste .env").
 *
 * @param projectId - Project id.
 * @param variables - Names and values, names unique.
 * @returns The whole list after the import.
 * @throws ApiRequestError when the request fails (409 past the limits).
 */
export function importEnvironment(
  projectId: string,
  variables: readonly EnvVarEntry[],
): Promise<EnvironmentVariable[]> {
  return apiJson(
    'POST',
    projectPath(projectId, '/environment/import'),
    EnvironmentVariableListSchema,
    { variables },
  );
}

/**
 * `DELETE /api/projects/:id/environment/:name`.
 *
 * @param projectId - Project id.
 * @param name - Variable name.
 * @returns Resolves once the variable is deleted.
 * @throws ApiRequestError when the request fails.
 */
export function deleteEnvironmentVariable(projectId: string, name: string): Promise<void> {
  return apiVoid('DELETE', projectPath(projectId, `/environment/${encodeURIComponent(name)}`));
}

/**
 * `GET /api/projects/:id/cues`: the project's cues, oldest first.
 *
 * @param projectId - Project id.
 * @returns The cues.
 * @throws ApiRequestError when the request fails (404 on a server without the route).
 */
export function fetchCues(projectId: string): Promise<Cue[]> {
  return apiJson('GET', projectPath(projectId, '/cues'), CueListSchema);
}

/**
 * `POST /api/projects/:id/cues`: creates a cue.
 *
 * @param projectId - Project id.
 * @param request - Name, kind, body and description.
 * @returns The new cue.
 * @throws ApiRequestError when the request fails (409 `CueApiError`
 *   `limit_reached` at 50 cues).
 */
export function createCue(projectId: string, request: CreateCueRequest): Promise<Cue> {
  return apiJson('POST', projectPath(projectId, '/cues'), CueSchema, request);
}

/**
 * `PATCH /api/cues/:id`: changes a cue.
 *
 * @param cueId - Cue id.
 * @param request - Fields to change, at least one.
 * @returns The updated cue.
 * @throws ApiRequestError when the request fails (422 when the body does not fit the kind).
 */
export function updateCue(cueId: string, request: UpdateCueRequest): Promise<Cue> {
  return apiJson('PATCH', `/api/cues/${encodeURIComponent(cueId)}`, CueSchema, request);
}

/**
 * `DELETE /api/cues/:id`.
 *
 * @param cueId - Cue id.
 * @returns Resolves once the cue is deleted.
 * @throws ApiRequestError when the request fails.
 */
export function deleteCue(cueId: string): Promise<void> {
  return apiVoid('DELETE', `/api/cues/${encodeURIComponent(cueId)}`);
}

/**
 * `POST /api/sessions/:id/cues/:cueId/run`: sends a prompt cue, or runs a
 * command cue, in a session of the cue's project.
 *
 * @param sessionId - Session id.
 * @param cueId - Cue id.
 * @returns The command the cue became.
 * @throws ApiRequestError when the request fails (409 `CueApiError`, 404
 *   for a cue of another project).
 */
export function runCue(sessionId: string, cueId: string): Promise<CueRunAccepted> {
  return apiJson(
    'POST',
    `/api/sessions/${encodeURIComponent(sessionId)}/cues/${encodeURIComponent(cueId)}/run`,
    CueRunAcceptedSchema,
  );
}

/**
 * Reads the problems of a refused agent setting from an error.
 *
 * @param error - Any thrown value.
 * @returns The problems of a 422 `AgentSettingsApiError`, or null.
 */
export function agentProblems(error: unknown): AgentSettingProblem[] | null {
  if (!(error instanceof ApiRequestError) || error.status !== 422) return null;
  const parsed = AgentSettingsApiErrorSchema.safeParse(error.body);
  return parsed.success ? parsed.data.problems : null;
}

/**
 * Reads the code of a refused environment change from an error.
 *
 * @param error - Any thrown value.
 * @returns The `EnvironmentApiError` code, or null.
 */
export function environmentErrorCode(error: unknown): EnvironmentErrorCode | null {
  if (!(error instanceof ApiRequestError)) return null;
  const parsed = EnvironmentApiErrorSchema.safeParse(error.body);
  return parsed.success ? parsed.data.code : null;
}

/**
 * Reads the code of a refused cue request from an error.
 *
 * @param error - Any thrown value.
 * @returns The `CueApiError` code, or null.
 */
export function cueErrorCode(error: unknown): CueErrorCode | null {
  if (!(error instanceof ApiRequestError)) return null;
  const parsed = CueApiErrorSchema.safeParse(error.body);
  return parsed.success ? parsed.data.code : null;
}

/**
 * Tells whether an error means the server has no such route yet (an older
 * server: the settings routes land separately from this modal).
 *
 * @param error - Any thrown value.
 * @returns True for a 404 or a 501.
 */
export function isMissingRoute(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 404 || error.status === 501);
}
