import { createRoute, useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { shellRoute } from '../../app/shell-route';
import { ArchivedPage } from './ArchivedPage';
import { PROJECT_BOARD_PATH, projectPageHref } from './paths';
import { ProjectPage } from './ProjectPage';
import { useRouteExists } from './use-sidebar';

/**
 * `/projects/$projectId`: the project's board when the board feature
 * registered it, else the project's sessions.
 *
 * @returns The redirect or the page.
 */
function ProjectRouteView() {
  const { projectId } = projectRoute.useParams();
  const router = useRouter();
  const hasBoard = useRouteExists(PROJECT_BOARD_PATH);
  useEffect(() => {
    if (!hasBoard) return;
    void router.navigate({ href: projectPageHref(PROJECT_BOARD_PATH, projectId), replace: true });
  }, [hasBoard, projectId, router]);
  if (hasBoard) return null;
  return <ProjectPage key={projectId} projectId={projectId} />;
}

/** `/projects/$projectId`: a project (its board, or its sessions). */
export const projectRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/projects/$projectId',
  component: ProjectRouteView,
});

/** `/archived`: archived sessions and projects, to unarchive them. */
export const archivedRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/archived',
  component: ArchivedPage,
});
