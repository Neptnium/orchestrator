import { SIGN_IN_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { SignInPage } from './SignInPage';

/**
 * `/settings/sign-in` (`SIGN_IN_SETTINGS_PAGE_PATH`): how long a login lasts,
 * then the identity providers, for admins. The former single sign-on page,
 * `/settings/sso`, redirects here (`instance-settings/redirects.ts`).
 */
export const signInSettingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: SIGN_IN_SETTINGS_PAGE_PATH,
  component: SignInPage,
});
