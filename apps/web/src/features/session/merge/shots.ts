import type { Shot, ShotGroup } from '../../../../scripts/shots';
import { MERGE_SESSION_ID } from '../../../../test/fixtures/v2/session/merge/data.ts';
import {
  INFO_SESSION_ID,
  type PullRequestScenario,
} from '../../../../test/fixtures/v2/session/panels/info/data.ts';

/** `localStorage` entries that open the side panel on the Info tab. */
const INFO_PANEL: Readonly<Record<string, string>> = {
  'shell.sidePanelTab': '"info"',
  'shell.sidePanelOpen': 'true',
};

/** The merge control, once its options are read. */
const CONTROL = 'section[aria-label="Pull request"] [role="group"][aria-label="Merge"] button';

/**
 * A desktop shot of the Info panel's merge control.
 *
 * @param name - Shot name suffix.
 * @param scenario - What `GET .../pull-request` answers.
 * @param extra - Other shot fields (mock, clicks, waitFor).
 * @returns The shot.
 */
function controlShot(name: string, scenario: PullRequestScenario, extra: Partial<Shot> = {}): Shot {
  return {
    name: `merge-${name}`,
    route: `/sessions/${INFO_SESSION_ID}`,
    viewports: ['desktop'],
    fullPage: false,
    storage: INFO_PANEL,
    waitFor: CONTROL,
    ...extra,
    mock: { infoPullRequest: scenario, ...extra.mock },
  };
}

export default [
  {
    order: 56,
    shots: [
      controlShot('ready', 'approved'),
      controlShot('blocked', 'checks-failing'),
      controlShot('menu', 'approved', {
        clicks: ['button[aria-label="Merge method for PR #95"]'],
      }),
      controlShot('reader', 'approved', {
        mock: { mergeAccess: 'reader' },
        waitFor: 'button:has-text("Request merge")',
      }),
      controlShot('request-dialog', 'approved', {
        mock: { mergeAccess: 'reader' },
        clicks: ['button:has-text("Request merge")'],
        waitFor: 'button:has-text("Request merge")',
      }),
      {
        name: 'merge-request-cards',
        route: `/sessions/${MERGE_SESSION_ID}`,
        fullPage: false,
        waitFor: 'h3:has-text("Merge requested")',
      },
      {
        name: 'mobile-merge',
        route: `/sessions/${INFO_SESSION_ID}`,
        viewports: ['mobile'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"' },
        mock: { infoPullRequest: 'approved' },
        clicks: ['button[aria-label="Show the session panel"]'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
