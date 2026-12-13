import {
  isSafeRedirectPath,
  SSO_LOGIN_ERROR_PARAM,
  SsoLoginErrorCodeSchema,
  type SsoLoginErrorCode,
} from '@app/protocol';
import { createRoute, useNavigate } from '@tanstack/react-router';
import { rootRoute } from '../../routes/root';
import { LoginPage } from './LoginPage';
import { redirectToSetupWhenNeeded } from './setup-route';

/** Search params of the login page. */
interface LoginSearch {
  /** Path to go back to after login. */
  redirect?: string;
  /** Why a sign-in with an identity provider failed (`internal` for a code this client does not know). */
  sso_error?: SsoLoginErrorCode;
}

/**
 * Keeps only same-site paths, so the redirect cannot send the user elsewhere,
 * and reads a failed sign-in's code leniently.
 *
 * @param search - Raw search params.
 * @returns The validated search params.
 */
export function validateLoginSearch(search: Record<string, unknown>): LoginSearch {
  const { redirect } = search;
  const ssoError = search[SSO_LOGIN_ERROR_PARAM];
  return {
    ...(typeof redirect === 'string' && isSafeRedirectPath(redirect) ? { redirect } : {}),
    ...(ssoError === undefined ? {} : { sso_error: SsoLoginErrorCodeSchema.parse(ssoError) }),
  };
}

/**
 * Login page bound to the route's search params.
 *
 * @returns The page.
 */
function LoginRoutePage() {
  const { redirect, sso_error: ssoError } = loginRoute.useSearch();
  const navigate = useNavigate();
  return (
    <LoginPage
      redirect={redirect}
      ssoError={ssoError}
      onDismissSsoError={() => {
        void navigate({
          to: '/login',
          search: redirect === undefined ? {} : { redirect },
          replace: true,
        });
      }}
    />
  );
}

/**
 * `/login`: the login page, outside the shell. `?redirect=` is where to go
 * after login; `?sso_error=` is why a sign-in with an identity provider
 * failed. While the server has no account, it opens the setup page.
 */
export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  validateSearch: validateLoginSearch,
  beforeLoad: redirectToSetupWhenNeeded,
  component: LoginRoutePage,
});
