import { CONTEXT_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { projectRecord } from '../../../test/fixtures/v2/shared/project';

const owner = {
  organizationAccount: organizationAccount('owner'),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};

export default [
  {
    order: 138,
    shots: [
      {
        name: 'context',
        route: CONTEXT_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: 'ul[aria-label="Context documents"]',
      },
      {
        name: 'context-document',
        route: CONTEXT_SETTINGS_PAGE_PATH,
        mock: owner,
        clicks: ['button:has-text("Release runbook")'],
        waitForAfter: 'ol[aria-label="Versions"]',
        fullPage: true,
      },
    ],
  },
] satisfies ShotGroup[];
