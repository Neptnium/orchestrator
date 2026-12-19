import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';

const member = { organizationAccount: organizationAccount('member') };

export default [
  {
    order: 66,
    shots: [
      {
        name: 'jobs',
        route: '/jobs',
        mock: member,
        waitFor: '[role="list"][aria-label="Jobs"]',
        fullPage: false,
      },
      {
        name: 'jobs-many',
        route: '/jobs',
        mock: { ...member, jobs: 'many' },
        waitFor: '[role="list"][aria-label="Jobs"]',
        fullPage: false,
        viewports: ['desktop'],
      },
      {
        name: 'jobs-mobile-navigation',
        route: '/automations',
        mock: member,
        viewports: ['mobile'],
        clicks: ['button[aria-label="Open navigation"]'],
        fullPage: false,
      },
      {
        name: 'jobs-empty',
        route: '/jobs',
        mock: { ...member, jobs: 'empty' },
        waitFor: 'text=No agent is working right now.',
        fullPage: false,
      },
    ],
  },
] satisfies readonly ShotGroup[];
