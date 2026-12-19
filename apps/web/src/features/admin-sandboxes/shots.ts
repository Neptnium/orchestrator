import { ADMIN_SANDBOXES_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { adminSandboxRows } from '../../../test/fixtures/v2/admin-sandboxes/data';

const page = ADMIN_SANDBOXES_SETTINGS_PAGE_PATH;
const instanceAdmin = { organizationAccount: organizationAccount('owner', true) };
const table = 'table caption';

// Reference: the owner's sandboxes mockup (PR description); the frame is the instance settings'.
export default [
  {
    order: 136,
    shots: [
      {
        name: 'admin-sandboxes',
        route: page,
        mock: instanceAdmin,
        waitFor: 'ul[aria-label="Sandbox counts"]',
      },
      {
        name: 'admin-sandboxes-expanded',
        route: page,
        viewports: ['desktop'],
        mock: instanceAdmin,
        waitFor: table,
        clicks: ['button[aria-label^="Show details of"] >> nth=0'],
      },
      {
        name: 'admin-sandboxes-confirm',
        route: page,
        viewports: ['desktop'],
        mock: instanceAdmin,
        waitFor: table,
        clicks: ['input[aria-label="Select every sandbox"]', 'button:has-text("Suspend selected")'],
      },
      {
        name: 'admin-sandboxes-reset',
        route: page,
        viewports: ['desktop'],
        mock: instanceAdmin,
        waitFor: table,
        clicks: [
          'button[aria-label^="Show details of"] >> nth=0',
          'button[aria-label^="Reset pay-482"]',
        ],
        waitForAfter: 'text=No unpushed changes reported',
      },
      {
        name: 'admin-sandboxes-reset-typed',
        route: page,
        mock: instanceAdmin,
        waitFor: 'ul[aria-label="Sandbox counts"]',
        clicks: ['input[aria-label^="Select Migrate"]', 'button:has-text("Reset selected")'],
        waitForAfter: 'text=Type reset to confirm',
      },
      {
        name: 'admin-sandboxes-empty',
        route: page,
        mock: { ...instanceAdmin, adminSandboxRows: [] },
      },
      {
        name: 'admin-sandboxes-unreachable',
        route: page,
        viewports: ['desktop'],
        mock: {
          ...instanceAdmin,
          adminSandboxesUnreachable: true,
          adminSandboxRows: adminSandboxRows.slice(0, 2),
        },
      },
      {
        name: 'admin-sandboxes-org-admin',
        route: page,
        viewports: ['desktop'],
        mock: { organizationAccount: organizationAccount('admin', false) },
        waitFor: table,
      },
    ],
  },
] satisfies readonly ShotGroup[];
