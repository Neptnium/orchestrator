import { SIGN_IN_SETTINGS_PAGE_PATH, SSO_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { SignInPage } from './SignInPage';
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

/**
 * `/settings/sign-in` (`SIGN_IN_SETTINGS_PAGE_PATH`): how long a login lasts,
 * then the identity providers, for admins.
 */
export const signInSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: SIGN_IN_SETTINGS_PAGE_PATH,
  component: SignInPage,
});
