import { createRoute, lazyRouteComponent, notFound } from '@tanstack/react-router';
import { rootRoute } from './root';

/**
 * `/dev/ui`: the V2 component gallery (every primitive in every state), for
 * development and screenshots. Public (no login) but compiled in only when
 * `__ORCH_DEV_ROUTES__` is true; otherwise the page is a 404 and the gallery
 * code is not in the bundle.
 */
export const devUiRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/dev/ui',
  beforeLoad: () => {
    if (!__ORCH_DEV_ROUTES__) notFound({ throw: true });
  },
  component: __ORCH_DEV_ROUTES__
    ? lazyRouteComponent(() => import('../dev/ui-gallery/Gallery'), 'Gallery')
    : () => null,
});
