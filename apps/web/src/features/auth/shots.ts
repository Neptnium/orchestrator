import type { ShotGroup } from '../../../scripts/shots';

export default [
  {
    order: 20,
    shots: [
      { name: 'login', route: '/login', authenticated: false, fullPage: false },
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
