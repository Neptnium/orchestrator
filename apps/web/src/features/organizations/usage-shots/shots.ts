import { BUDGETS_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../../scripts/shots';
import { organizationAccount, team } from '../../../../test/fixtures/v2/organizations/data';
import { projectRecord } from '../../../../test/fixtures/v2/shared/project';

const owner = {
  organizationAccount: organizationAccount('owner', true),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};
const loaded = '[aria-labelledby="usage-heading"] table';
const tab = (name: string) => `role=tab[name="${name}"]`;

export default [
  {
    order: 136,
    shots: [
      {
        name: 'organization-usage',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
      },
      {
        name: 'organization-usage-models',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: [tab('Models')],
        waitForAfter: 'tbody th >> text=claude-opus-4-5',
      },
      {
        name: 'organization-usage-accounts',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: loaded,
        clicks: [tab('Accounts')],
        waitForAfter: '[data-usage-plan]',
      },
      {
        name: 'organization-usage-long',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, organizationUsage: 'long' },
        waitFor: loaded,
        clicks: [tab('Models')],
        waitForAfter: 'tbody th >> text=/with-a-very-long-name-1$/',
      },
      {
        name: 'organization-usage-empty',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, organizationUsage: 'empty' },
        waitFor: '[data-usage-empty]',
      },
      {
        name: 'organization-usage-error',
        route: BUDGETS_SETTINGS_PAGE_PATH,
        mock: { ...owner, organizationUsage: 'error' },
        waitFor: '[aria-labelledby="usage-heading"] [role="alert"]',
      },
    ],
  },
] satisfies ShotGroup[];
