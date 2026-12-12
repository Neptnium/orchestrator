import type { Shot, ShotGroup } from '../../../../../scripts/shots';
import { REVIEWER_SESSION_ID } from '../../../../../test/fixtures/v2/session/panels/review/data.ts';
import { fixtureSessionPath } from '../../../../../test/fixtures/v2/shared/sessions.ts';

/** `localStorage` entries that open the side panel on the Review tab. */
const REVIEW_PANEL: Readonly<Record<string, string>> = {
  'shell.sidePanelTab': '"review"',
  'shell.sidePanelOpen': 'true',
};

/** Ready once the panel shows its controls. */
const CONTROLS = 'section[aria-label="Review controls"]';

/**
 * A desktop shot of the Review panel.
 *
 * @param name - Shot name, after `worker-review-`.
 * @param slug - Fixture session.
 * @param extra - Scenario, clicks, readiness, mockup.
 * @returns The shot.
 */
function desktop(name: string, slug: string, extra: Partial<Shot> = {}): Shot {
  return {
    name: name === '' ? 'worker-review' : `worker-review-${name}`,
    route: fixtureSessionPath(slug),
    viewports: ['desktop'],
    fullPage: false,
    storage: REVIEW_PANEL,
    waitFor: CONTROLS,
    ...extra,
  };
}

/**
 * A phone shot of the Review panel, in the panel sheet.
 *
 * @param name - Shot name, after `mobile-review`.
 * @param slug - Fixture session.
 * @param extra - Scenario, further clicks, mockup.
 * @returns The shot.
 */
function mobile(name: string, slug: string, extra: Partial<Shot> = {}): Shot {
  return {
    name: name === '' ? 'mobile-review' : `mobile-review-${name}`,
    route: fixtureSessionPath(slug),
    viewports: ['mobile'],
    fullPage: false,
    storage: REVIEW_PANEL,
    ...extra,
    clicks: ['button[aria-label="Show the session panel"]', ...(extra.clicks ?? [])],
  };
}

/** Collapses the Review controls and Review summary sections (to show the history). */
const COLLAPSE_TOP = [
  'section[aria-label="Review controls"] h2 button',
  'section[aria-label="Review summary"] h2 button',
];

export default [
  {
    order: 70,
    shots: [
      // V2WorkerReview.html: christmas-bauble's approved review, the reviewer of the mockup.
      desktop('', 'christmas-bauble', { mockup: 'V2WorkerReview.html' }),
      // V2Panels.html "Review summary cards": the delivered changes of #95.
      desktop('changes-delivered', 'speed-trap', { mockup: 'V2Panels.html' }),
      desktop('no-pull-request', 'elf-run'),
      desktop('refused-tooltip', 'elf-run', { hover: 'button:has-text("Trigger review")' }),
      desktop('ready', 'star-trails'),
      desktop('draft', 'speed-trap', { mock: { reviewScenario: 'draft' } }),
      desktop('queued', 'speed-trap', { mock: { reviewScenario: 'queued' } }),
      desktop('reviewing', 'sleigh-bus'),
      desktop('approved-comments', 'speed-trap', { mock: { reviewScenario: 'approved-comments' } }),
      desktop('changes-undelivered', 'reindeer-tracker'),
      desktop('long-comment', 'reindeer-tracker', { clicks: ['button:has-text("Show more")'] }),
      desktop('cancelled', 'speed-trap', { mock: { reviewScenario: 'cancelled' } }),
      desktop('failed', 'speed-trap', { mock: { reviewScenario: 'failed' } }),
      desktop('closed', 'speed-trap', { mock: { reviewScenario: 'closed' } }),
      desktop('history', 'speed-trap', {
        mock: { reviewScenario: 'history' },
        clicks: COLLAPSE_TOP,
      }),
      desktop('history-open', 'speed-trap', {
        mock: { reviewScenario: 'history' },
        clicks: [
          ...COLLAPSE_TOP,
          'ul[aria-label="Earlier reviews"] > li:first-child > button',
          'button:has-text("Show archived reviews")',
        ],
      }),
      desktop('reviewer-menu', 'christmas-bauble', {
        clicks: ['button[aria-label^="Reviewer:"]'],
      }),
      desktop('unavailable', 'speed-trap', {
        mock: { reviewScenario: 'unavailable' },
        waitFor: 'text=Reviews are not available',
      }),
      desktop('error', 'speed-trap', {
        mock: { reviewScenario: 'error' },
        waitFor: 'text=Could not load the reviews',
      }),
      {
        name: 'reviewer-session-review',
        route: `/sessions/${REVIEWER_SESSION_ID}`,
        viewports: ['desktop'],
        fullPage: false,
        storage: REVIEW_PANEL,
        waitFor: 'section[aria-label="Reviewing for"]',
      },
    ],
  },
  {
    order: 105,
    shots: [
      mobile('', 'speed-trap', { mockup: 'V2MobilePanel.html' }),
      mobile('undelivered', 'reindeer-tracker'),
      mobile('history', 'speed-trap', {
        mock: { reviewScenario: 'history' },
        clicks: COLLAPSE_TOP,
      }),
      mobile('no-pull-request', 'elf-run'),
    ],
  },
] satisfies readonly ShotGroup[];
