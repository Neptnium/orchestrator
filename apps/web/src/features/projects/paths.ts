/*
 * Paths of project pages that other features register (the board, the
 * orchestrator chat). The project page and the sidebar link to them only when
 * the router has them (`useRouteExists`), so nothing here is a dead link.
 */

/** The project's board, registered by the board feature. */
export const PROJECT_BOARD_PATH = '/projects/$projectId/board';

/** The project's orchestrator chat, registered by the orchestrator feature. */
export const PROJECT_ORCHESTRATOR_PATH = '/projects/$projectId/orchestrator';

/**
 * Builds the URL of a project page from its path.
 *
 * @param path - A path with a `$projectId` parameter.
 * @param projectId - Project id.
 * @returns The URL.
 */
export function projectPageHref(path: string, projectId: string): string {
  return path.replace('$projectId', encodeURIComponent(projectId));
}
