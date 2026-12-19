import { BUDGETS_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';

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
        fullPage: true,
      },
      {
        name: 'admin-usage-accounts',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: [tab('Agent accounts')],
        waitForAfter: '[data-usage-plan]',
      },
      {
        name: 'admin-usage-drill-down',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: ['role=button[name="Alex Moreau"]'],
        waitForAfter: 'role=tab[name="Projects"][aria-selected="true"]',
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
      },
      {
        name: 'admin-usage-empty',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, usageInsights: 'empty' },
        waitFor: '[data-usage-empty]',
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
