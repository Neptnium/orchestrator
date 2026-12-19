import { BUDGETS_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions';

const owner = {
  organizationAccount: organizationAccount('owner', true),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};
const loaded = '[aria-labelledby="usage-breakdown"] table';
const tab = (name: string) => `role=tab[name="${name}"]`;

export default [
  {
    order: 136,
    shots: [
      {
        name: 'admin-usage',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
      },
      {
        name: 'admin-usage-limits',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        hover: 'role=button[name="Edit limits of Team API key"] >> nth=-1',
      },
      {
        name: 'admin-usage-accounts',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: [tab('Agent accounts')],
        waitForAfter: '[data-usage-plan]',
        hover: '#usage-breakdown-table tbody tr:last-child',
      },
      {
        name: 'admin-usage-drill-down',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: ['role=button[name="Alex Moreau"]'],
        waitForAfter: 'role=tab[name="Projects"][selected=true]',
        hover: '#usage-breakdown-table tbody tr:last-child',
      },
      {
        name: 'admin-usage-limit-dialog',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: ['role=button[name="Edit limits of Alex Moreau"]'],
        waitForAfter: 'role=dialog',
      },
      {
        name: 'admin-usage-long',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, usageInsights: 'long' },
        waitFor: loaded,
        clicks: [tab('Models')],
        hover: '#usage-breakdown-table tbody tr:last-child',
      },
      {
        name: 'admin-usage-empty',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, usageInsights: 'empty' },
        waitFor: '[data-usage-empty]',
      },
      {
        name: 'composer-usage-limit-warning',
        route: fixtureSessionPath('santa-badge'),
        mock: { usageLimitBanner: 'warning' },
        waitFor: '[data-usage-limit-banner]',
      },
      {
        name: 'composer-usage-limit-exceeded',
        route: fixtureSessionPath('santa-badge'),
        mock: { usageLimitBanner: 'exceeded' },
        waitFor: '[data-usage-limit-banner]',
      },
      {
        name: 'usage-alert-notifications',
        route: `/projects/${projectRecord().id}/board`,
        mock: { ...owner, notifications: 'usage' },
        clicks: ['button[aria-label^="Notifications"]'],
        waitForAfter: 'text=Usage forecast over a monthly limit',
      },
      {
        name: 'admin-usage-error',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, usageInsights: 'error' },
        waitFor: '[role="alert"]',
      },
    ],
  },
] satisfies ShotGroup[];
