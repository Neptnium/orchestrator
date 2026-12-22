import { SANDBOX_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { SandboxSettingsPage } from './SandboxSettingsPage';

/**
 * `/settings/organization/sandboxes` (`SANDBOX_SETTINGS_PAGE_PATH`): size,
 * running at once, idle stop, isolation and project images of sandboxes.
 */
export const sandboxSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: SANDBOX_SETTINGS_PAGE_PATH,
  component: SandboxSettingsPage,
});
