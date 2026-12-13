import { SSO_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { SsoSettingsPage } from './SsoSettingsPage';

/**
 * `/settings/sso` (`SSO_SETTINGS_PAGE_PATH`): the instance's identity
 * providers, for admins.
 */
export const ssoSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: SSO_SETTINGS_PAGE_PATH,
  component: SsoSettingsPage,
});
