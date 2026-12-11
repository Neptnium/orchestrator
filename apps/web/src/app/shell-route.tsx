import { createRoute } from '@tanstack/react-router';
import { requireLogin } from '../features/auth/require-login';
import { rootRoute } from '../routes/root';
import { AppShell } from '../shell/AppShell';

/**
 * Pathless layout route of every signed-in page: checks the login, then
 * renders the screen shell around the matched page. Pages register as its
 * children in `registry.ts` (`shellRoutes`).
 */
export const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'shell',
  beforeLoad: requireLogin,
  component: AppShell,
});
