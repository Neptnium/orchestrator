import {
  DriverInfoSchema,
  SidebarPinsSchema,
  type PinKind,
  type ReorderPins,
  type SidebarPins,
  ProjectAccessSchema,
  ProjectListSchema,
  PROJECT_REPOSITORY_OPTIONS_PATH,
  ProjectRepositoryListSchema,
  ProjectRepositoryOptionListSchema,
  ProjectRepositorySchema,
  ProjectSchema,
  SessionDetailSchema,
  SessionSummarySchema,
  type CreateProjectRequest,
  type AddProjectRepository,
  type CreateSessionRequest,
  type DriverInfo,
  type Project,
  type ProjectAccess,
  type ProjectScope,
  type ProjectRepository,
  type ProjectRepositoryOption,
  type SessionDetail,
  type SessionSummary,
  type UpdateProjectRequest,
  type UpdateProjectAccess,
  type UpdateProjectRepository,
  type UpdateSessionRequest,
} from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

/*
 * Project routes of the REST API, and the session routes the sidebar uses
 * (docs/protocol.md "REST API", "Projects", "Session metadata"). Responses
 * are validated with the protocol schemas.
 */

/** Schema of `GET /api/sessions`. */
const SessionListSchema = SessionSummarySchema.array();

/** Schema of `GET /api/drivers`. */
const DriverListSchema = DriverInfoSchema.array();

/**
 * Builds the path of a project or one of its sub-resources.
 *
 * @param scope - Project id, or `none` for the project-less sessions (stream only).
 * @param suffix - Path after the id, starting with `/`, or empty.
 * @returns The path.
 */
function projectPath(scope: ProjectScope, suffix = ''): string {
  return `/api/projects/${encodeURIComponent(scope)}${suffix}`;
}

/**
 * Lists known repository choices for project creation and settings.
 * @param organizationId - Organization to scope the choices to.
 * @returns The connections and their known repositories.
 */
export function fetchProjectRepositoryOptions(
  organizationId?: string,
): Promise<ProjectRepositoryOption[]> {
  const search = organizationId === undefined ? '' : `?${new URLSearchParams({ organizationId })}`;
  return apiJson(
    'GET',
    `${PROJECT_REPOSITORY_OPTIONS_PATH}${search}`,
    ProjectRepositoryOptionListSchema,
  );
}

/**
 * Lists the project's checkout settings.
 * @param projectId - Project id.
 * @returns Primary first, then the remaining repositories.
 */
export function fetchProjectRepositories(projectId: string): Promise<ProjectRepository[]> {
  return apiJson('GET', projectPath(projectId, '/repositories'), ProjectRepositoryListSchema);
}

/**
 * Adds a checkout to a project.
 * @param projectId - Project id.
 * @param input - New repository.
 * @returns The new checkout.
 */
export function addProjectRepository(
  projectId: string,
  input: AddProjectRepository,
): Promise<ProjectRepository> {
  return apiJson('POST', projectPath(projectId, '/repositories'), ProjectRepositorySchema, input);
}

/**
 * Changes a repository's workspace settings or promotes it to primary.
 * @param projectId - Project id.
 * @param repositoryId - Repository id.
 * @param input - Checkout changes.
 * @returns The updated checkout.
 */
export function updateProjectRepository(
  projectId: string,
  repositoryId: string,
  input: UpdateProjectRepository,
): Promise<ProjectRepository> {
  return apiJson(
    'PATCH',
    projectPath(projectId, `/repositories/${encodeURIComponent(repositoryId)}`),
    ProjectRepositorySchema,
    input,
  );
}

/**
 * Removes a secondary checkout.
 * @param projectId - Project id.
 * @param repositoryId - Repository id.
 * @returns When removal completes.
 */
export function removeProjectRepository(projectId: string, repositoryId: string): Promise<void> {
  return apiVoid(
    'DELETE',
    projectPath(projectId, `/repositories/${encodeURIComponent(repositoryId)}`),
  );
}

/**
 * `GET /api/projects`: the user's projects, archived ones included, by name.
 *
 * @param organizationId - Explicit organization for this tab, when available.
 * @returns The projects.
 * @throws ApiRequestError when the request fails.
 */
export function fetchProjects(organizationId?: string): Promise<Project[]> {
  const search = organizationId === undefined ? '' : `?${new URLSearchParams({ organizationId })}`;
  return apiJson('GET', `/api/projects${search}`, ProjectListSchema);
}

/**
 * `GET /api/projects/:id`: one project.
 *
 * @param projectId - Project id.
 * @returns The project.
 * @throws ApiRequestError with status 404 when the project does not exist.
 */
export function fetchProject(projectId: string): Promise<Project> {
  return apiJson('GET', projectPath(projectId), ProjectSchema);
}

/**
 * Reads visibility, selected project members and management permission.
 * @param projectId - Project id.
 * @returns The current access configuration.
 */
export function fetchProjectAccess(projectId: string): Promise<ProjectAccess> {
  return apiJson('GET', projectPath(projectId, '/access'), ProjectAccessSchema);
}

/**
 * Saves the requested changes to project access.
 * @param projectId - Project id.
 * @param request - New visibility or member selection.
 * @returns The updated access configuration.
 */
export function updateProjectAccess(
  projectId: string,
  request: UpdateProjectAccess,
): Promise<ProjectAccess> {
  return apiJson('PATCH', projectPath(projectId, '/access'), ProjectAccessSchema, request);
}

/**
 * `POST /api/projects`: creates a project.
 *
 * @param request - Name and repository; default branch, branch prefix, colour
 *   and initial are optional (the server fills them in).
 * @returns The new project.
 * @throws ApiRequestError when the request fails (400 when invalid).
 */
export function createProject(request: CreateProjectRequest): Promise<Project> {
  return apiJson('POST', '/api/projects', ProjectSchema, request);
}

/**
 * `PATCH /api/projects/:id`: changes a project's settings, or archives it.
 *
 * @param projectId - Project id.
 * @param request - Fields to change, at least one.
 * @returns The updated project.
 * @throws ApiRequestError when the request fails.
 */
export function updateProject(projectId: string, request: UpdateProjectRequest): Promise<Project> {
  return apiJson('PATCH', projectPath(projectId), ProjectSchema, request);
}

/**
 * Archives or restores a project (`PATCH { archived }`).
 *
 * @param projectId - Project id.
 * @param archived - True to archive, false to restore.
 * @returns The updated project.
 * @throws ApiRequestError when the request fails.
 */
export function setProjectArchived(projectId: string, archived: boolean): Promise<Project> {
  return updateProject(projectId, { archived });
}

/**
 * `GET /api/sessions?projectId=&archived=`: the sessions of a scope.
 *
 * @param scope - A project id, or `none` for project-less sessions.
 * @param archived - True lists archived sessions only. False lists active sessions.
 * @returns Session summaries, newest first (at most 500).
 * @throws ApiRequestError when the request fails (404 for an unknown project).
 */
export function fetchScopeSessions(
  scope: ProjectScope,
  archived = false,
): Promise<SessionSummary[]> {
  const query = new URLSearchParams({ projectId: scope });
  if (archived) query.set('archived', 'true');
  return apiJson('GET', `/api/sessions?${query}`, SessionListSchema);
}

/**
 * `POST /api/sessions`: creates a session, here a worker in a project.
 *
 * @param request - Name, project, role, title, driver.
 * @returns The new session.
 * @throws ApiRequestError when the request fails (409 for an archived
 *   project or an unavailable driver, 429 at the sandbox limit).
 */
export function createProjectSession(request: CreateSessionRequest): Promise<SessionDetail> {
  return apiJson('POST', '/api/sessions', SessionDetailSchema, request);
}

/**
 * `PATCH /api/sessions/:id`: changes a session's title, pin or archive state.
 *
 * @param sessionId - Session id.
 * @param request - Fields to change, at least one.
 * @returns The updated session.
 * @throws ApiRequestError when the request fails.
 */
export function updateSession(
  sessionId: string,
  request: UpdateSessionRequest,
): Promise<SessionDetail> {
  return apiJson(
    'PATCH',
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    SessionDetailSchema,
    request,
  );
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
 * Path of a scope's project stream (`GET /api/projects/:scope/stream`).
 *
 * @param scope - Project id, or `none` for the project-less sessions.
 * @returns The path.
 */
export function projectStreamPath(scope: ProjectScope): string {
  return projectPath(scope, '/stream');
}

/**
 * Reads the signed-in user's visible pins in the selected organization.
 *
 * @param organizationId - Explicit organization, when supplied by the server.
 * @param signal - Cancels a stale list request during a pin mutation.
 * @returns Visible pins and their session summaries.
 */
export function fetchPins(organizationId?: string, signal?: AbortSignal): Promise<SidebarPins> {
  return apiJson('GET', pinsPath(organizationId), SidebarPinsSchema, undefined, signal);
}

/**
 * Sets or clears a personal pin.
 *
 * @param organizationId - Current organization.
 * @param kind - Kind of row.
 * @param id - Resource id.
 * @param pinned - Desired state.
 * @returns When the change has been persisted.
 */
export function setPin(
  organizationId: string | undefined,
  kind: PinKind,
  id: string,
  pinned: boolean,
): Promise<void> {
  return apiVoid(
    pinned ? 'PUT' : 'DELETE',
    pinsPath(organizationId, `/${kind}/${encodeURIComponent(id)}`),
  );
}

/**
 * Saves the visible pin order of a sidebar group.
 *
 * @param organizationId - Current organization.
 * @param order - Group and ordered resource ids.
 * @returns When the order has been persisted.
 */
export function reorderPins(organizationId: string | undefined, order: ReorderPins): Promise<void> {
  return apiVoid('PATCH', pinsPath(organizationId, '/order'), order);
}

function pinsPath(organizationId?: string, suffix = ''): string {
  const search = organizationId === undefined ? '' : `?${new URLSearchParams({ organizationId })}`;
  return `/api/pins${suffix}${search}`;
}
