import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';

/**
 * `/projects/$projectId/board`: the project's board, in a chunk of its own.
 * `/projects/$projectId` redirects here (features/projects).
 */
export const boardRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/projects/$projectId/board',
  component: lazyRouteComponent(() => import('./BoardRouteView'), 'BoardRouteView'),
});
