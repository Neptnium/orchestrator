import { createRoute, lazyRouteComponent, notFound } from '@tanstack/react-router';
import { rootRoute } from '../../../routes/root';

/**
 * `/dev/composer`: the composer in each state (V2Composer.html's layout), for
 * development and screenshots. Public (no login) and compiled in only when
 * `__ORCH_DEV_ROUTES__` is true, like `/dev/ui`; otherwise the page is a 404
 * and the sheet is not in the bundle.
 */
export const devComposerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/dev/composer',
  beforeLoad: () => {
    if (!__ORCH_DEV_ROUTES__) notFound({ throw: true });
  },
  component: __ORCH_DEV_ROUTES__
    ? lazyRouteComponent(() => import('./dev/ComposerSheet'), 'ComposerSheet')
    : () => null,
});
