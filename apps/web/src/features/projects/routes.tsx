import { NO_PROJECT } from '@app/protocol';
import { createRoute, notFound, useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { shellRoute } from '../../app/shell-route';
import { ArchivedPage, ArchivedProjectsPage } from './ArchivedPage';
import { PROJECT_BOARD_PATH } from './paths';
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
    void router.navigate({
      to: PROJECT_BOARD_PATH,
      params: { projectId },
      search: true,
      replace: true,
    });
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

/** `/archived`: archived personal sessions. */
export const archivedRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/archived',
  component: () => <ArchivedPage scope={NO_PROJECT} />,
});

/** `/projects/$projectId/archived`: the archive for a single project. */
export const projectArchiveRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/projects/$projectId/archived',
  beforeLoad: ({ params }) => {
    if (params.projectId === NO_PROJECT) notFound({ throw: true });
  },
  component: () => {
    const { projectId } = projectArchiveRoute.useParams();
    return <ArchivedPage key={projectId} scope={projectId} />;
  },
});

/** `/projects/archived`: archived projects in the current organization. */
export const archivedProjectsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/projects/archived',
  component: ArchivedProjectsPage,
});
