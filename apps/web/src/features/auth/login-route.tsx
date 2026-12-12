import { createRoute } from '@tanstack/react-router';
import { rootRoute } from '../../routes/root';
import { LoginPage } from './LoginPage';
import { redirectToSetupWhenNeeded } from './setup-route';

/** Search params of the login page. */
interface LoginSearch {
  /** Path to go back to after login. */
  redirect?: string;
}

/**
 * Keeps only same-site paths, so the redirect cannot send the user elsewhere.
 *
 * @param search - Raw search params.
 * @returns The validated search params.
 */
function validateLoginSearch(search: Record<string, unknown>): LoginSearch {
  const { redirect } = search;
  const safe =
    typeof redirect === 'string' && redirect.startsWith('/') && !redirect.startsWith('//');
  return safe ? { redirect } : {};
}

/**
 * Login page bound to the route's search params.
 *
 * @returns The page.
 */
function LoginRoutePage() {
  const { redirect } = loginRoute.useSearch();
  return <LoginPage redirect={redirect} />;
}

/**
 * `/login`: the login page, outside the shell. `?redirect=` is where to go
 * after login. While the server has no account, it opens the setup page.
 */
export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  validateSearch: validateLoginSearch,
  beforeLoad: redirectToSetupWhenNeeded,
  component: LoginRoutePage,
});
