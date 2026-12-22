import { ORGANIZATION_DATA_SETTINGS_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';

const owner = { organizationAccount: organizationAccount('owner') };
const instanceAdmin = { organizationAccount: organizationAccount('owner', true) };
const ready = 'input[type="number"]';

// Settings › Data: the Retention card for an organization owner, and the
// installation defaults and storage limits the instance administrator adds.
export default [
  {
    order: 140,
    shots: [
      {
        name: 'data-settings',
        route: ORGANIZATION_DATA_SETTINGS_PATH,
        mock: owner,
        waitFor: ready,
      },
      {
        name: 'data-settings-inherit',
        route: ORGANIZATION_DATA_SETTINGS_PATH,
        mock: { ...owner, dataLifecycle: 'inherit' },
        waitFor: ready,
      },
      {
        name: 'data-settings-instance-admin',
        route: ORGANIZATION_DATA_SETTINGS_PATH,
        mock: instanceAdmin,
        waitFor: 'text=Storage limits',
        fullPage: true,
      },
      {
        name: 'data-settings-long',
        route: ORGANIZATION_DATA_SETTINGS_PATH,
        mock: { ...instanceAdmin, dataLifecycle: 'long', installationData: 'defaults' },
        waitFor: 'text=Storage limits',
        fullPage: true,
      },
      {
        // Public links blocked by the owner; an administrator sees the rule
        // without the switch.
        name: 'data-settings-public-links',
        route: ORGANIZATION_DATA_SETTINGS_PATH,
        mock: { ...owner, publicationPolicy: true },
        waitFor: 'text=Anonymous artifact links',
        fullPage: true,
      },
      {
        name: 'data-settings-public-links-admin',
        route: ORGANIZATION_DATA_SETTINGS_PATH,
        mock: { organizationAccount: organizationAccount('admin'), publicationPolicy: true },
        waitFor: 'text=Anonymous artifact links',
      },
      {
        name: 'data-settings-error',
        route: ORGANIZATION_DATA_SETTINGS_PATH,
        mock: { ...owner, dataLifecycle: 'error' },
        waitFor: 'text=Data settings are unavailable',
      },
    ],
  },
] satisfies readonly ShotGroup[];
