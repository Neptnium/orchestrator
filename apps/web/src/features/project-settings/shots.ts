import type { Shot, ShotGroup } from '../../../scripts/shots';
import { organizationAccount } from '../../../test/fixtures/v2/organizations/data.ts';
import { projectAccessMock } from '../../../test/fixtures/v2/projects/creation.ts';
import {
  LONG_COMMAND,
  PASTED_ENV,
  settingsProject,
  settingsProjectInOrganization,
  settingsUrl,
} from '../../../test/fixtures/v2/project-settings/data.ts';
import type { SettingsTab } from './settings-url';

/** Project data used throughout the settings gallery. */
const SETTINGS_MOCK = { sampleProject: settingsProject };

/** Waits for the modal's tab title (the project and its tab loaded). */
const READY = '[role="dialog"][aria-label="Project settings"] h2';

/**
 * A desktop shot of a settings tab, next to its mockup when one exists.
 *
 * @param tab - The tab.
 * @param mockup - Mockup file in docs/design/v2/preview, if any.
 * @returns The shot.
 */
function desktopTab(tab: SettingsTab, mockup?: string): Shot {
  return {
    name: `settings-${tab}`,
    route: settingsUrl(tab),
    mock: SETTINGS_MOCK,
    ...(mockup === undefined ? {} : { mockup }),
    viewports: ['desktop'],
    fullPage: false,
    waitFor: READY,
  };
}

/**
 * Answers the organization policy request in the page: the artifacts
 * fixture owns that route with an empty policy, and the Sandbox tab shows
 * the values a project inherits from it. Mirrors `settingsOrganizationPolicy`
 * (test/fixtures/v2/project-settings/data.ts); Playwright serializes the
 * function, so it cannot import it.
 */
function organizationPolicy(): void {
  const gib = 1024 ** 3;
  const body = JSON.stringify({
    policy: { sandboxResources: { default: { cpus: 2, memoryBytes: 4 * gib }, pidsLimit: 4096 } },
    instanceDefaults: { sandboxResources: { diskBytes: 20 * gib } },
    sandboxResourceBounds: {
      ceiling: { cpus: 16, memoryBytes: 32 * gib },
      inherited: {
        default: { cpus: 4, memoryBytes: 8 * gib },
        autoApproveMax: { cpus: 4, memoryBytes: 8 * gib },
        approvalMax: { cpus: 8, memoryBytes: 16 * gib },
      },
    },
    affectedProjects: [],
  });
  const fetchFirst = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return /\/api\/organizations\/[^/]+\/policies$/.test(new URL(url, location.href).pathname)
      ? Promise.resolve(
          new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
        )
      : fetchFirst(input, init);
  };
}

/** cctf-2 in an organization, edited by its owner, for the Sandbox tab's inherited fields. */
const ORGANIZATION_MOCK = {
  sampleProject: settingsProjectInOrganization,
  organizationAccount: organizationAccount('owner'),
};

/**
 * The same project with a starting size of 6 vCPU saved before the
 * workspace lowered its automatic maximum to 4: the tab says 4 applies.
 */
const CLAMPED_MOCK = {
  ...ORGANIZATION_MOCK,
  sampleProject: {
    ...settingsProjectInOrganization,
    settings: {
      ...settingsProjectInOrganization.settings,
      sandboxResources: { default: { cpus: 6 } },
    },
  },
};

/**
 * A phone shot of a settings screen (no phone mockup exists for the modal).
 *
 * @param tab - The tab, or undefined for the navigation screen.
 * @returns The shot.
 */
function mobileScreen(tab?: SettingsTab): Shot {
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
      // The tabs over the speed-trap session, next to their mockups where
      // one exists (the mockups predate ST9's regrouping).
      desktopTab('general', 'V2Settings-General.html'),
      desktopTab('repositories'),
      desktopTab('agents', 'V2Settings-Agents.html'),
      desktopTab('sandbox'),
      desktopTab('environment', 'V2Settings-Environment.html'),
      desktopTab('integrations'),
      // Inherited fields: a project in an organization, two values overridden.
      {
        name: 'settings-sandbox-inherited',
        route: settingsUrl('sandbox'),
        mock: ORGANIZATION_MOCK,
        initScript: organizationPolicy,
        fullPage: false,
        waitFor: 'section[aria-label="Size"] input[placeholder="4"]',
      },
      {
        name: 'settings-sandbox-size-clamped',
        route: settingsUrl('sandbox'),
        mock: CLAMPED_MOCK,
        initScript: organizationPolicy,
        fullPage: false,
        waitFor: 'section[aria-label="Size"] input[placeholder="4"]',
      },
      {
        name: 'settings-sandbox-inherited-running',
        route: settingsUrl('sandbox'),
        mock: ORGANIZATION_MOCK,
        initScript: organizationPolicy,
        fullPage: false,
        waitFor: 'section[aria-label="Size"] input[placeholder="4"]',
        hover: '[role="dialog"] button[aria-label="Reset idle stop to inherited"]',
      },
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
        // Auto is the default, and for Claude Code the sentence says who decides.
        name: 'settings-agents-approval-menu',
        route: settingsUrl('agents'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button[aria-label^="Worker approval"]'],
      },
      {
        name: 'settings-scripts-edited',
        route: settingsUrl('sandbox'),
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
        route: settingsUrl('sandbox'),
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
        route: settingsUrl('agents'),
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        mock: { ...SETTINGS_MOCK, projectSettings: { cues: 'long' } },
      },
      {
        name: 'settings-cues-edit',
        route: settingsUrl('agents'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button[aria-label="Edit the Run checks cue"]'],
      },
      {
        name: 'settings-cues-run-menu',
        route: settingsUrl('agents'),
        mock: SETTINGS_MOCK,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: READY,
        clicks: ['button[aria-label="Send the Review my changes cue"]'],
      },
      // Phones: a full-screen page whose first screen is the navigation.
      mobileScreen(),
      mobileScreen('general'),
      // The merge rows on Repositories, with "Agent merges" on Auto.
      {
        name: 'settings-repositories-merges',
        route: settingsUrl('repositories'),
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
      mobileScreen('repositories'),
      mobileScreen('agents'),
      mobileScreen('sandbox'),
      mobileScreen('environment'),
      mobileScreen('integrations'),
    ],
  },
] satisfies ShotGroup[];
