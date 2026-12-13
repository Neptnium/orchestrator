import { SOURCE_CONTROL_SETTINGS_PAGE_PATH, sourceControlSettingsUrl } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import {
  GITHUB_APP_ID,
  GITLAB_CONNECTED_ID,
} from '../../../test/fixtures/v2/source-control/data.ts';

const page = SOURCE_CONTROL_SETTINGS_PAGE_PATH;

export default [
  {
    order: 130,
    shots: [
      { name: 'source-control', route: page, waitFor: 'ul[aria-label="Connections"]' },
      { name: 'source-control-empty', route: page, mock: { sourceControlConnections: [] } },
      {
        name: 'source-control-connect-github',
        route: page,
        clicks: ['button:has-text("Connect GitHub")', 'text=Organization'],
        fills: [['input[placeholder="your-org"]', 'cctf-team']],
      },
      {
        name: 'source-control-connect-gitlab',
        route: page,
        clicks: ['button:has-text("Connect GitLab")'],
        fills: [['input[inputmode="url"]', 'https://gitlab.internal.example.com']],
      },
      {
        name: 'source-control-installed',
        route: sourceControlSettingsUrl({ connection: GITHUB_APP_ID, outcome: 'installed' }),
        viewports: ['desktop'],
      },
      {
        name: 'source-control-authorized',
        route: sourceControlSettingsUrl({ connection: GITLAB_CONNECTED_ID, outcome: 'authorized' }),
        viewports: ['desktop'],
      },
      {
        name: 'source-control-state-expired',
        route: sourceControlSettingsUrl({ error: 'state_expired' }),
        viewports: ['desktop'],
      },
      {
        name: 'source-control-remove',
        route: page,
        viewports: ['desktop'],
        clicks: ['button[aria-label="Remove gitlab.com"]'],
      },
      {
        name: 'source-control-no-key',
        route: page,
        viewports: ['desktop'],
        mock: { sourceControlEncryption: false },
      },
      {
        name: 'source-control-unavailable',
        route: page,
        mock: { sourceControlState: 'missing' },
      },
      {
        name: 'source-control-error',
        route: page,
        viewports: ['desktop'],
        mock: { sourceControlState: 'error' },
      },
    ],
  },
] satisfies readonly ShotGroup[];
