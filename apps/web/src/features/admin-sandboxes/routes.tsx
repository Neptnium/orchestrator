import { ADMIN_SANDBOXES_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { AdminSandboxesPage } from './AdminSandboxesPage';

/**
 * `/settings/sandboxes` (`ADMIN_SANDBOXES_SETTINGS_PAGE_PATH`): the live
 * sandboxes of the organizations an admin governs, in the instance settings.
 */
export const adminSandboxesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: ADMIN_SANDBOXES_SETTINGS_PAGE_PATH,
  component: AdminSandboxesPage,
});
