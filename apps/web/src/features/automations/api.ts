import {
  ArtifactPageSchema,
  AutomationApiErrorSchema,
  AutomationListSchema,
  AutomationRunPageSchema,
  AutomationRunSchema,
  AutomationSchema,
  MIN_AUTOMATION_INTERVAL_MINUTES,
  SchedulePreviewSchema,
  type ArtifactListQuery,
  type CreateAutomationRequest,
  type SchedulePreviewRequest,
  type UpdateAutomationRequest,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid, errorMessage } from '../../lib/http';

const automationsPath = '/api/automations';
const artifactsPath = '/api/artifacts';

function automationPath(id: string) {
  return `${automationsPath}/${encodeURIComponent(id)}`;
}

function withQuery(path: string, values: Record<string, string | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, value);
  }
  return params.size > 0 ? `${path}?${params}` : path;
}

/**
 * Project automations, sorted by name by the API.
 * @param projectId - Selected project id.
 * @returns The validated automation list.
 */
export function fetchAutomations(projectId: string) {
  return apiJson('GET', withQuery(automationsPath, { projectId }), AutomationListSchema);
}

/**
 * Creates an automation in the selected project.
 * @param projectId - Selected project id.
 * @param request - New schedule, prompt and agent settings.
 * @returns The created automation.
 */
export function createAutomation(projectId: string, request: CreateAutomationRequest) {
  return apiJson(
    'POST',
    `/api/projects/${encodeURIComponent(projectId)}/automations`,
    AutomationSchema,
    request,
  );
}

/**
 * Applies a partial update to an automation.
 * @param id - Automation id.
 * @param request - Fields to update.
 * @returns The updated automation.
 */
export function updateAutomation(id: string, request: UpdateAutomationRequest) {
  return apiJson('PATCH', automationPath(id), AutomationSchema, request);
}

/**
 * Deletes an automation and its run history.
 * @param id - Automation id.
 * @returns A promise that resolves after deletion.
 */
export function deleteAutomation(id: string) {
  return apiVoid('DELETE', automationPath(id));
}

/**
 * Starts a manual automation run.
 * @param id - Automation id.
 * @returns The recorded run.
 */
export function runAutomation(id: string) {
  return apiJson('POST', `${automationPath(id)}/run`, AutomationRunSchema);
}

/**
 * Reads the next page of history.
 * @param id - Automation id.
 * @param before - The preceding page's last run id.
 * @returns The page and its more-pages flag.
 */
export function fetchRuns(id: string, before?: string) {
  return apiJson(
    'GET',
    withQuery(`${automationPath(id)}/runs`, { before }),
    AutomationRunPageSchema,
  );
}

/**
 * Lets the server's scheduler compute upcoming times.
 * @param request - Valid schedule and requested count.
 * @returns Timestamps from the scheduler.
 */
export function previewSchedule(request: SchedulePreviewRequest) {
  return apiJson('POST', `${automationsPath}/preview`, SchedulePreviewSchema, request);
}

/**
 * Reads artifact metadata for the chosen project and/or session.
 * @param query - Scope and pagination cursor.
 * @returns The artifact metadata page.
 */
export function fetchArtifacts(
  query: Pick<ArtifactListQuery, 'projectId' | 'sessionId' | 'before'>,
) {
  const { projectId, sessionId, before } = query;
  return apiJson(
    'GET',
    withQuery(artifactsPath, { projectId, sessionId, before }),
    ArtifactPageSchema,
  );
}

/**
 * Builds a same-origin attachment URL used directly by the browser.
 * @param id - Artifact id.
 * @returns The content route.
 */
export function artifactDownloadPath(id: string) {
  return `${artifactsPath}/${encodeURIComponent(id)}/content`;
}

/**
 * Recognizes deployments where the requested route has yet to be configured.
 * @param error - Error from the feature API.
 * @returns Whether the feature is unavailable.
 */
export function featureUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.status === 404 || error.status === 501 || /\bnot configured\b/i.test(error.message))
  );
}

/**
 * Translates a manual-run conflict or reports the server error.
 * @param error - Error from an automation request.
 * @returns A user-facing message.
 */
export function automationError(error: unknown): string {
  if (featureUnavailable(error)) return 'Automations are not available on this server yet.';
  if (error instanceof ApiRequestError && error.status === 409) {
    const body = AutomationApiErrorSchema.safeParse(error.body);
    if (body.success && body.data.code === 'run_in_progress') {
      return 'A run is already in progress. Try again after it finishes.';
    }
    if (body.success && body.data.code === 'run_too_soon') {
      return `Wait at least ${MIN_AUTOMATION_INTERVAL_MINUTES.toString()} minutes after the last run started before running again.`;
    }
  }
  return errorMessage(error);
}
