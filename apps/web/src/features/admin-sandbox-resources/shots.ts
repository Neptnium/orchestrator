import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import { RESOURCE_SESSION_ID } from '../../../test/fixtures/v2/sandbox-resources/data';

// The tier editor lives in the Policies page (`features/organizations`); these
// shots cover it and the timeline card that states the tiers.
const instanceAdmin = { organizationAccount: organizationAccount('owner', true) };

export default [
  {
    order: 136,
    shots: [
      {
        name: 'sandbox-resource-tiers',
        route: '/settings/organization/policies',
        mock: { ...instanceAdmin, sandboxTiers: 'set' },
        waitFor: 'input[name="autoApproveMax.cpus"]',
        hover: 'input[name="pidsLimit"]',
      },
      {
        name: 'sandbox-resource-tiers-invalid',
        route: '/settings/organization/policies',
        mock: { ...instanceAdmin, sandboxTiers: 'empty' },
        waitFor: 'input[name="autoApproveMax.cpus"]',
        fills: [
          ['input[name="default.cpus"]', '4'],
          ['input[name="autoApproveMax.cpus"]', '2'],
          ['input[name="approvalMax.memoryBytes"]', '48'],
        ],
        hover: 'input[name="pidsLimit"]',
      },
      {
        name: 'resource-request-tiers',
        route: `/sessions/${RESOURCE_SESSION_ID}`,
        mock: instanceAdmin,
        waitFor: 'section h3:has-text("Sandbox resource request")',
        fullPage: false,
      },
    ],
  },
] satisfies readonly ShotGroup[];
