import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';

/**
 * `/projects/$projectId/orchestrator`: the project's orchestrator, its home
 * until a session exists, then its chat. In a chunk of its own (the chat
 * blocks and the composer).
 */
export const orchestratorRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/projects/$projectId/orchestrator',
  component: lazyRouteComponent(() => import('./OrchestratorRouteView'), 'OrchestratorRouteView'),
});
