import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';

/** An owner of the organization who also administers the instance: every Admin entry. */
const admin = { organizationAccount: organizationAccount('owner', true) };
const group = 'nav[aria-label="Main"] h2 button[aria-expanded="true"]';

export default [
  {
    order: 138,
    shots: [
      {
        name: 'admin-group',
        route: '/',
        mock: admin,
        viewports: ['desktop'],
        waitFor: group,
        fullPage: false,
      },
      {
        name: 'admin-page',
        route: '/settings/organization/members',
        mock: admin,
        viewports: ['desktop'],
        waitFor: group,
        fullPage: false,
      },
      {
        name: 'admin-folded-page',
        route: '/settings/organization/teams',
        mock: admin,
        viewports: ['desktop'],
        waitFor: group,
        fullPage: false,
      },
      {
        name: 'admin-rail',
        route: '/settings/organization/policies',
        mock: admin,
        viewports: ['desktop'],
        storage: { 'shell.sidebarOpen': 'false' },
        waitFor: 'nav[aria-label="Main"] [role="group"][aria-label="Admin"]',
        fullPage: false,
      },
      {
        name: 'admin-drawer',
        route: '/settings/organization/members',
        mock: admin,
        viewports: ['mobile'],
        clicks: ['button[aria-label="Open navigation"]'],
        waitFor: 'button[aria-label="Open navigation"]',
        fullPage: false,
      },
    ],
  },
] satisfies ShotGroup[];
