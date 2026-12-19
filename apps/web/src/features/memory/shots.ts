import { MEMORY_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount, team } from '../../../test/fixtures/v2/organizations/data';
import { project, projectRecord } from '../../../test/fixtures/v2/shared/project';

const owner = {
  organizationAccount: organizationAccount('owner'),
  sampleProject: { ...projectRecord(), organizationId: team.id },
};

export default [
  {
    order: 137,
    shots: [
      {
        name: 'memory',
        route: MEMORY_SETTINGS_PAGE_PATH,
        mock: owner,
        waitFor: 'ul[aria-label="Memory entries"]',
        fullPage: true,
      },
      {
        name: 'project-settings-memory',
        route: `/?settings=${project.id}&settingsTab=memory`,
        waitFor: 'ul[aria-label="Memory entries"]',
      },
    ],
  },
] satisfies ShotGroup[];
