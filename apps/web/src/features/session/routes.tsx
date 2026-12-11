import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { HomePage } from './HomePage';

/** `/`: the home page (empty state on desktop, session list on phones). */
export const homeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/',
  component: HomePage,
});

/** `/sessions/$sessionId`: the live session page, in a chunk of its own. */
export const sessionRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/sessions/$sessionId',
  component: lazyRouteComponent(() => import('./SessionRouteView'), 'SessionRouteView'),
});
