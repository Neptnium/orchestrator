import { SANDBOX_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';
import {
  sandboxSettingsDefaults,
  sandboxSettingsReadOnly,
  sandboxSettingsWithPolicy,
} from '../../../test/fixtures/v2/sandbox-settings/data';

const page = SANDBOX_SETTINGS_PAGE_PATH;
const instanceAdmin = { organizationAccount: organizationAccount('owner', true) };
const size = 'input[name="autoApproveMax.cpus"]';

// Reference: agent-orchestrator's settings sections
// (frontend/src/renderer/components/settings/SettingsSection.tsx): a titled
// section over a rounded card of rows.
export default [
  {
    order: 137,
    shots: [
      {
        name: 'sandbox-settings',
        route: page,
        fullPage: true,
        mock: { ...instanceAdmin, sandboxTiers: 'set' },
        waitFor: size,
      },
      {
        // One home: each control shows the value in effect, the policy's when it decides.
        name: 'sandbox-settings-policy',
        route: page,
        mock: { ...instanceAdmin, sandboxSettings: sandboxSettingsWithPolicy, sandboxTiers: 'set' },
        waitFor: size,
        hover: 'form[aria-label="Isolation"] select',
      },
      {
        // The tier order, checked before saving.
        name: 'sandbox-settings-order',
        route: page,
        viewports: ['desktop'],
        mock: { ...instanceAdmin, sandboxTiers: 'empty' },
        waitFor: size,
        fills: [
          ['input[name="default.cpus"]', '4'],
          [size, '2'],
        ],
      },
      {
        // Running at once: the limits moved from the budgets, sessions under Advanced.
        name: 'sandbox-settings-running',
        route: page,
        mock: { ...instanceAdmin, sandboxTiers: 'set' },
        waitFor: size,
        clicks: ['summary:has-text("Advanced · sessions")'],
      },
      {
        // The case that started the settings plan: a value equal to the
        // server limit is accepted and says so; one above it names the limit.
        name: 'sandbox-settings-limit',
        route: page,
        mock: { ...instanceAdmin, sandboxTiers: 'empty' },
        waitFor: size,
        fills: [
          [size, '16'],
          ['input[name="approvalMax.cpus"]', '20'],
        ],
      },
      {
        name: 'sandbox-settings-org-admin',
        route: page,
        fullPage: true,
        viewports: ['desktop'],
        mock: {
          organizationAccount: organizationAccount('admin', false),
          sandboxSettings: sandboxSettingsReadOnly,
          sandboxTiers: 'set',
        },
        waitFor: size,
      },
      {
        name: 'sandbox-settings-defaults',
        route: page,
        viewports: ['desktop'],
        mock: { ...instanceAdmin, sandboxSettings: sandboxSettingsDefaults, sandboxTiers: 'empty' },
        waitFor: size,
      },
      {
        name: 'sandbox-settings-error',
        route: page,
        viewports: ['desktop'],
        mock: { ...instanceAdmin, sandboxSettings: 'error' },
        waitFor: '[role=alert]',
      },
    ],
  },
] satisfies readonly ShotGroup[];
