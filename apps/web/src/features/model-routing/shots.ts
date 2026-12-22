import { AGENTS_SETTINGS_PAGE_PATH, MODEL_ROUTING_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data';

// No mockup: the pages reuse the instance settings' frame (source control).
export default [
  {
    order: 132,
    shots: [
      {
        name: 'agents-and-models',
        route: AGENTS_SETTINGS_PAGE_PATH,
        fullPage: true,
        waitFor: 'button[role="switch"]',
      },
      {
        // "What may run" with its limits turned on and a draft typed: the
        // policy fixture has none saved.
        name: 'agents-and-models-what-may-run',
        route: AGENTS_SETTINGS_PAGE_PATH,
        mock: { organizationAccount: organizationAccount('owner', true) },
        waitFor: 'form[aria-label="What may run"]',
        clicks: [
          'form[aria-label="What may run"] [role="switch"] >> nth=0',
          'form[aria-label="What may run"] label:has-text("Claude Code")',
          'form[aria-label="What may run"] label:has-text("Codex")',
          'form[aria-label="What may run"] [role="switch"] >> nth=1',
        ],
        fills: [
          [
            'form[aria-label="What may run"] input[placeholder="Model IDs, separated by commas"] >> nth=1',
            'claude-opus-4-1, claude-sonnet-4-5',
          ],
        ],
      },
      {
        name: 'agents-and-models-error',
        route: AGENTS_SETTINGS_PAGE_PATH,
        viewports: ['desktop'],
        mock: { installationSettingsState: 'failed' },
      },
      { name: 'model-routing', route: MODEL_ROUTING_SETTINGS_PAGE_PATH, fullPage: true },
    ],
  },
] satisfies readonly ShotGroup[];
