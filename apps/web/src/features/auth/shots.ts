import { footerAccount } from '../../../test/fixtures/v2/auth/account';
import type { ShotGroup } from '../../../scripts/shots';

export default [
  {
    order: 20,
    shots: [
      {
        name: 'ux1-footer',
        route: '/',
        viewports: ['desktop'],
        mock: { organizationAccount: footerAccount },
        clicks: ['nav button[aria-haspopup="dialog"][aria-label^="Account:"]'],
        waitForAfter: '[role="dialog"][aria-label="Account"]',
      },
      {
        name: 'ux1-footer-mobile',
        route: '/',
        viewports: ['mobile'],
        mock: { organizationAccount: footerAccount },
        clicks: [
          'button[aria-label="Open navigation"]',
          'nav button[aria-haspopup="dialog"][aria-label^="Account:"]',
        ],
        waitForAfter: '[role="dialog"][aria-label="Account"]',
      },
      {
        name: 'ux1-collapsed',
        route: '/',
        storage: { 'shell.sidebarOpen': 'false' },
      },
      {
        name: 'ux1-rail-tooltip',
        route: '/',
        viewports: ['desktop'],
        storage: { 'shell.sidebarOpen': 'false' },
        hover: 'nav a[aria-label="cctf-2"]',
      },
      { name: 'ux1-settings', route: '/settings' },
      {
        name: 'ux1-settings-mobile',
        route: '/settings',
        viewports: ['mobile'],
        clicks: ['button[aria-label="Open navigation"]'],
      },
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
