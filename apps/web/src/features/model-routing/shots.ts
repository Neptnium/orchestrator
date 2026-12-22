import { AGENTS_SETTINGS_PAGE_PATH, MODEL_ROUTING_SETTINGS_PAGE_PATH } from '@app/protocol';
import type { ShotGroup } from '../../../scripts/shots';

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
        name: 'agents-and-models-error',
        route: AGENTS_SETTINGS_PAGE_PATH,
        viewports: ['desktop'],
        mock: { installationSettingsState: 'failed' },
      },
      { name: 'model-routing', route: MODEL_ROUTING_SETTINGS_PAGE_PATH, fullPage: true },
    ],
  },
] satisfies readonly ShotGroup[];
