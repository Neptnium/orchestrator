import type { ShotGroup } from '../../../scripts/shots';

export default [
  {
    order: 20,
    shots: [
      { name: 'login', route: '/login', authenticated: false, fullPage: false },
      // No mockup: the identity providers' buttons follow the login card's look.
      {
        name: 'login-sso',
        route: '/login',
        authenticated: false,
        mock: {
          ssoLoginProviders: [
            { slug: 'okta', displayName: 'Okta' },
            { slug: 'google', displayName: 'Google' },
          ],
        },
        fullPage: false,
      },
      {
        name: 'login-sso-error',
        route: '/login?sso_error=domain_not_allowed',
        authenticated: false,
        mock: { ssoLoginProviders: [{ slug: 'okta', displayName: 'Okta' }] },
        fullPage: false,
      },
      // No mockup: the setup page follows the login page's look.
      {
        name: 'setup',
        route: '/setup',
        authenticated: false,
        mock: { setupNeeded: true },
        fullPage: false,
      },
    ],
  },
] satisfies readonly ShotGroup[];
