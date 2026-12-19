import type { Shot, ShotGroup } from '../../../scripts/shots';
import { projectAccessMock } from '../../../test/fixtures/v2/projects/creation.ts';
import {
  LONG_COMMAND,
  PASTED_ENV,
  settingsProject,
  settingsUrl,
} from '../../../test/fixtures/v2/project-settings/data.ts';

/** Project data used throughout the settings gallery. */
const SETTINGS_MOCK = { sampleProject: settingsProject };

/** Waits for the modal's tab title (the project and its tab loaded). */
const READY = '[role="dialog"][aria-label="Project settings"] h2';

/**
 * A desktop shot of a settings tab next to its mockup.
 *
 * @param tab - The tab (and the mockup's name).
 * @param mockup - Mockup file in docs/design/v2/preview.
 * @returns The shot.
 */
function desktopTab(
  tab: 'general' | 'agents' | 'scripts' | 'environment' | 'cues',
  mockup: string,
): Shot {
  return {
    name: `settings-${tab}`,
    route: settingsUrl(tab),
    mock: SETTINGS_MOCK,
    mockup,
    viewports: ['desktop'],
    fullPage: false,
    waitFor: READY,
  };
}

/**
 * A phone shot of a settings screen (no phone mockup exists for the modal).
 *
 * @param tab - The tab, or undefined for the navigation screen.
 * @returns The shot.
 */
function mobileScreen(tab?: 'general' | 'agents' | 'scripts' | 'environment' | 'cues'): Shot {
  return {
    name: `settings-mobile-${tab ?? 'nav'}`,
    route: settingsUrl(tab),
    mock: SETTINGS_MOCK,
    viewports: ['mobile'],
    fullPage: false,
    waitFor: '[role="dialog"][aria-label="Project settings"]',
  };
}

export default [
  {
    order: 130,
    shots: [
      {
        name: 'settings-project-access',
        route: `${settingsUrl()}&settingsTab=access`,
        mock: projectAccessMock,
        fullPage: false,
        waitFor: '[role="dialog"] input[value="public"]',
      },
      // The five tabs over the speed-trap session, each next to its mockup.
      desktopTab('general', 'V2Settings-General.html'),
      desktopTab('agents', 'V2Settings-Agents.html'),
      desktopTab('scripts', 'V2Settings-Scripts.html'),
      desktopTab('environment', 'V2Settings-Environment.html'),
      desktopTab('cues', 'V2Settings-Cues.html'),
      // States of the tabs.
      {
        name: 'settings-general-rename',
        route: settingsUrl('general'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button[aria-label="Rename project"]'],
      },
      {
        name: 'settings-agents-model-menu',
        route: settingsUrl('agents'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button[aria-label^="Reviewer model"]'],
      },
      {
        name: 'settings-scripts-edited',
        route: settingsUrl('scripts'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button:has-text("Add step")'],
        fills: [
          ['textarea[aria-label="Step 2 command"]', LONG_COMMAND],
          ['input[aria-label="Step 3 time limit in minutes"]', '500'],
        ],
      },
      {
        name: 'settings-scripts-cleanup',
        route: settingsUrl('scripts'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['[role="tab"]:has-text("Cleanup")'],
      },
      {
        name: 'settings-environment-twelve',
        route: settingsUrl('environment'),
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        mock: { ...SETTINGS_MOCK, projectSettings: { environment: 'twelve' } },
      },
      {
        name: 'settings-environment-add',
        route: settingsUrl('environment'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button:has-text("Add variable")'],
        fills: [
          ['form[aria-label="Add variable"] input', 'SMTP_USER'],
          ['form[aria-label="Add variable"] textarea', 'ctf'],
        ],
      },
      {
        name: 'settings-environment-paste',
        route: settingsUrl('environment'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button:has-text("Paste .env")'],
        fills: [['form[aria-label="Paste .env"] textarea', PASTED_ENV]],
      },
      {
        name: 'settings-environment-missing',
        route: settingsUrl('environment'),
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        mock: { ...SETTINGS_MOCK, projectSettings: { environment: 'missing' } },
      },
      {
        name: 'settings-cues-long',
        route: settingsUrl('cues'),
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        mock: { ...SETTINGS_MOCK, projectSettings: { cues: 'long' } },
      },
      {
        name: 'settings-cues-edit',
        route: settingsUrl('cues'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button[aria-label="Edit the Run checks cue"]'],
      },
      {
        name: 'settings-cues-run-menu',
        route: settingsUrl('cues'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button[aria-label="Send the Review my changes cue"]'],
      },
      // Phones: a full-screen page whose first screen is the navigation.
      mobileScreen(),
      mobileScreen('general'),
      // The merge rows at the end of General, with "Agent merges" on Auto.
      {
        name: 'settings-general-merges',
        route: settingsUrl('general'),
        mock: SETTINGS_MOCK,
        fullPage: false,
        waitFor: READY,
        clicks: ['[role="radiogroup"][aria-label="Agent merges"] [role="radio"]:has-text("Auto")'],
      },
      {
        name: 'settings-danger-zone',
        route: settingsUrl('general'),
        mock: SETTINGS_MOCK,
        fullPage: false,
        hover: '[role="dialog"] button:text-is("Archive project")',
        waitFor: READY,
      },
      {
        name: 'settings-archive-project',
        route: settingsUrl('general'),
        mock: SETTINGS_MOCK,
        fullPage: false,
        clicks: ['[role="dialog"] button:text-is("Archive project")'],
        waitFor: READY,
        waitForAfter: 'h2:text-is("Archive project?")',
      },
      mobileScreen('agents'),
      mobileScreen('scripts'),
      mobileScreen('environment'),
      mobileScreen('cues'),
    ],
  },
] satisfies ShotGroup[];
