import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';

/** An owner of the organization who also administers the instance: every settings section. */
const admin = { organizationAccount: organizationAccount('owner', true) };
const main = 'nav[aria-label="Main"]';
const settings = 'nav[aria-label="Settings sections"]';

export default [
  {
    order: 138,
    shots: [
      {
        name: 'settings-main-sidebar',
        route: '/',
        mock: admin,
        viewports: ['desktop'],
        waitFor: main,
        fullPage: false,
      },
      {
        name: 'settings-personal',
        route: '/settings/tokens',
        mock: admin,
        viewports: ['desktop'],
        waitFor: settings,
        fullPage: false,
      },
      {
        name: 'settings-organization',
        route: '/settings/organization/members',
        mock: admin,
        viewports: ['desktop', 'mobile'],
        waitFor: 'main h2',
        fullPage: false,
      },
      {
        name: 'settings-instance',
        route: '/settings/source-control',
        mock: admin,
        viewports: ['desktop'],
        waitFor: 'main h2',
        fullPage: false,
      },
      {
        name: 'settings-drawer',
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
