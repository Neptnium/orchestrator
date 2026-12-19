import type { Shot, ShotGroup } from '../../../../../scripts/shots';
import { fixtureSessionPath } from '../../../../../test/fixtures/v2/shared/sessions.ts';
import {
  INFO_EMPTY_SESSION_ID,
  INFO_SESSION_ID,
  type PullRequestScenario,
  type UsageScenario,
} from '../../../../../test/fixtures/v2/session/panels/info/data.ts';

/** `localStorage` entries that open the side panel on the Info tab. */
const INFO_PANEL: Readonly<Record<string, string>> = {
  'shell.sidePanelTab': '"info"',
  'shell.sidePanelOpen': 'true',
};

/** Page of the Info panel's own speed-trap session (V2WorkerInfo.html). */
const INFO_ROUTE = `/sessions/${INFO_SESSION_ID}`;

/** Page of the Info panel's speed-trap copy before its first push (no pull request yet). */
const EMPTY_ROUTE = `/sessions/${INFO_EMPTY_SESSION_ID}`;

/** Waits for the Info tab's pull request section to have settled on its card or message. */
const PULL_REQUEST_SETTLED = 'section[aria-label="Pull request"] :is(h3, p, a)';

/**
 * A desktop shot of the Info panel in one pull request scenario.
 *
 * @param scenario - What `GET .../pull-request` answers.
 * @param route - Session page; the Info session by default.
 * @returns The shot.
 */
function pullRequestShot(scenario: PullRequestScenario, route = INFO_ROUTE): Shot {
  return {
    name: `info-pr-${scenario}`,
    route,
    viewports: ['desktop'],
    fullPage: false,
    storage: INFO_PANEL,
    mock: { infoPullRequest: scenario },
    waitFor: PULL_REQUEST_SETTLED,
  };
}

/**
 * A desktop shot of the Info panel in one usage scenario.
 *
 * @param scenario - What `GET /api/usage` answers.
 * @returns The shot.
 */
function usageShot(scenario: UsageScenario): Shot {
  return {
    name: `info-usage-${scenario}`,
    route: INFO_ROUTE,
    viewports: ['desktop'],
    fullPage: false,
    storage: INFO_PANEL,
    mock: { infoUsage: scenario },
    waitFor: 'section[aria-label="Account"] :is(p, [role="img"])',
  };
}

export default [
  {
    order: 55,
    shots: [
      // The mockup's state: PR #95 checks running, review required, toggles, activity, usage under pace.
      {
        name: 'worker-info',
        mockup: 'V2WorkerInfo.html',
        route: INFO_ROUTE,
        viewports: ['desktop'],
        fullPage: false,
        storage: INFO_PANEL,
        waitFor: 'section[aria-label="Account"] [role="img"]',
      },
      // A project-less chat: no pull request, commits or pull request controls (QA3).
      {
        name: 'chat-info',
        route: fixtureSessionPath('challenge-list'),
        viewports: ['desktop'],
        fullPage: false,
        storage: INFO_PANEL,
        waitFor: 'section[aria-label="Session"]',
      },
      {
        name: 'chat-info-mobile',
        route: fixtureSessionPath('challenge-list'),
        viewports: ['mobile'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"' },
        waitFor: 'button[aria-label="Show the session panel"]',
        clicks: ['button[aria-label="Show the session panel"]'],
        waitForAfter: 'section[aria-label="Session"]',
      },
      // What the agent was told: the Instructions section, its project memory opened (QA3).
      {
        name: 'info-instructions',
        route: INFO_ROUTE,
        viewports: ['desktop'],
        fullPage: false,
        storage: INFO_PANEL,
        waitFor: 'section[aria-label="Instructions"] details',
        clicks: ['section[aria-label="Instructions"] summary:has-text("Project memory")'],
      },
      {
        name: 'info-instructions-mobile',
        route: INFO_ROUTE,
        viewports: ['mobile'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"' },
        waitFor: 'button[aria-label="Show the session panel"]',
        clicks: [
          'button[aria-label="Show the session panel"]',
          'section[aria-label="Instructions"] summary:has-text("Project memory")',
        ],
        waitForAfter: 'section[aria-label="Instructions"] details[open]',
      },
      // Every status combination of V2Panels.html's "Pull request card".
      { ...pullRequestShot('approved'), mockup: 'V2Panels.html' },
      pullRequestShot('checks-failing'),
      pullRequestShot('fixing-ci'),
      pullRequestShot('conflicts'),
      pullRequestShot('changes-requested'),
      pullRequestShot('addressing-review'),
      pullRequestShot('behind'),
      pullRequestShot('host-blocked'),
      pullRequestShot('no-checks'),
      pullRequestShot('draft'),
      pullRequestShot('merged'),
      pullRequestShot('closed'),
      pullRequestShot('long'),
      // No pull request yet, no git host (toggles disabled), the git host failing.
      pullRequestShot('none', EMPTY_ROUTE),
      pullRequestShot('not-configured'),
      {
        ...pullRequestShot('error', EMPTY_ROUTE),
        waitFor: 'section[aria-label="Pull request"] [role="alert"]',
      },
      // The sample session's own pull request (star-trails: awaiting review), toggles off.
      {
        name: 'info-toggles-off',
        route: fixtureSessionPath('star-trails'),
        viewports: ['desktop'],
        fullPage: false,
        storage: INFO_PANEL,
        waitFor: PULL_REQUEST_SETTLED,
      },
      // Archived: toggles disabled with the reason.
      {
        name: 'info-archived',
        route: fixtureSessionPath('gift-wrap'),
        viewports: ['desktop'],
        fullPage: false,
        storage: INFO_PANEL,
        waitFor: PULL_REQUEST_SETTLED,
      },
      // The commits row opened.
      {
        name: 'info-commits-open',
        route: INFO_ROUTE,
        viewports: ['desktop'],
        fullPage: false,
        storage: INFO_PANEL,
        waitFor: 'button[aria-controls][aria-expanded="false"]:has-text("3 commits")',
        clicks: ['button:has-text("3 commits")'],
      },
      // Usage meters in each state (V2Panels.html "Usage meters with the pace marker").
      usageShot('ahead-of-pace'),
      usageShot('critical'),
      usageShot('unknown'),
      usageShot('expired'),
      usageShot('unpaced'),
      usageShot('long'),
      // Twenty meters: the pinned account keeps to 45 % of the panel and its list scrolls.
      usageShot('many'),
      usageShot('none'),
      usageShot('missing'),
      { ...usageShot('error'), waitFor: 'section[aria-label="Account"] [role="alert"]' },
    ],
  },
  {
    order: 101,
    shots: [
      // The panel sheet on a phone (V2MobilePanel.html).
      {
        name: 'mobile-info',
        mockup: 'V2MobilePanel.html',
        route: INFO_ROUTE,
        viewports: ['mobile'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"' },
        clicks: ['button[aria-label="Show the session panel"]'],
        waitFor: 'button[aria-label="Show the session panel"]',
      },
      {
        name: 'mobile-info-usage',
        route: INFO_ROUTE,
        viewports: ['mobile'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"' },
        mock: { infoUsage: 'critical' },
        clicks: [
          'button[aria-label="Show the session panel"]',
          'section[aria-label="Session controls"] h2 button',
        ],
      },
      {
        name: 'mobile-info-none',
        route: fixtureSessionPath('elf-run'),
        viewports: ['mobile'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"' },
        clicks: ['button[aria-label="Show the session panel"]'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
