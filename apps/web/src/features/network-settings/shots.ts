import { NETWORK_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { footerAccount } from '../../../test/fixtures/v2/auth/account';
import {
  networkSettingsDefault,
  networkSettingsFromEnvironment,
  networkSettingsLong,
} from './fixtures';

const page = NETWORK_SETTINGS_PAGE_PATH;
/** An instance administrator who also owns the organization: both parts of the page. */
const owner = { organizationAccount: footerAccount };
const hosts = 'form[aria-label="Allowed hosts"]';

// No mockup: the page reuses the settings frame (model routing, source control).
export default [
  {
    order: 132,
    shots: [
      { name: 'network', route: page, mock: owner, waitFor: hosts, fullPage: true },
      {
        name: 'network-environment',
        route: page,
        mock: { ...owner, networkSettings: networkSettingsFromEnvironment },
        waitFor: hosts,
      },
      {
        name: 'network-default',
        route: page,
        viewports: ['desktop'],
        mock: { networkSettings: networkSettingsDefault },
        waitFor: hosts,
      },
      {
        name: 'network-long',
        route: page,
        viewports: ['desktop'],
        mock: { networkSettings: networkSettingsLong },
        waitFor: hosts,
        fullPage: true,
      },
      {
        name: 'network-invalid',
        route: page,
        waitFor: hosts,
        fills: [['textarea[placeholder^="pkgs.example.com"]', 'pkgs.example.com\nhttps://nope']],
      },
      {
        name: 'network-project-rules',
        route: page,
        mock: owner,
        waitFor: hosts,
        // The organization policy of the samples is empty: projects can add
        // their own hosts (switched off here), and the MCP servers are not
        // limited (switched on here, under Advanced: open it first).
        clicks: [
          '[role="switch"] >> nth=2',
          'summary:has-text("Advanced")',
          '[role="switch"] >> nth=3',
        ],
        fullPage: true,
      },
      {
        name: 'network-built-in',
        route: page,
        viewports: ['desktop'],
        waitFor: hosts,
        clicks: ['summary:has-text("Show the built-in hosts")'],
      },
      {
        name: 'network-error',
        route: page,
        viewports: ['desktop'],
        mock: { networkState: 'error' },
      },
    ],
  },
] satisfies readonly ShotGroup[];
