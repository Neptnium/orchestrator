import type { ShotGroup } from '../../../../scripts/shots';
import { composerSessionBySlug } from '../../../../test/fixtures/v2/session/composer/data.ts';

/**
 * Route of a composer fixture session's page.
 *
 * @param slug - Fixture slug (`composer-queued`).
 * @returns The path.
 */
function composerRoute(slug: string): string {
  return `/sessions/${composerSessionBySlug(slug).detail.id}`;
}

/** Selector of the composer's model pill. */
const MODEL_PILL = 'button[aria-label^="Model: "]';

/** A long pasted query should keep the no-results message inside the picker. */
const LONG_SEARCH = [['input[aria-label="Search agents and models"]', 'x'.repeat(260)]] as const;

export default [
  {
    order: 80,
    shots: [
      // Composer: every state on one sheet (V2Composer.html's layout), then the real pages.
      {
        name: 'composer-sheet',
        route: '/dev/composer',
        viewports: ['desktop'],
        waitFor: 'text=Composer and pickers',
        mockup: 'V2Composer.html',
      },
      {
        name: 'composer-idle',
        route: composerRoute('composer-codex'),
        viewports: ['desktop'],
        fullPage: false,
      },
      {
        name: 'composer-queued',
        route: composerRoute('composer-queued'),
        viewports: ['desktop'],
        fullPage: false,
      },
      {
        name: 'composer-manage-queue',
        route: composerRoute('composer-manage-queue'),
        waitFor: 'button[aria-label^="Edit queued message"]',
        fullPage: false,
      },
      {
        name: 'composer-edit-queued',
        route: composerRoute('composer-manage-queue'),
        clicks: ['button[aria-label^="Edit queued message"]'],
        waitForAfter: 'textarea[aria-label="Edit queued message"], textarea:focus',
        fullPage: false,
      },
      {
        name: 'composer-picker-claude',
        route: composerRoute('composer-queued'),
        viewports: ['desktop'],
        fullPage: false,
        clicks: [MODEL_PILL],
      },
      {
        name: 'composer-picker-codex',
        route: composerRoute('composer-codex'),
        viewports: ['desktop'],
        fullPage: false,
        clicks: [MODEL_PILL],
      },
      {
        name: 'composer-effort',
        route: composerRoute('composer-codex'),
        viewports: ['desktop'],
        fullPage: false,
        clicks: [MODEL_PILL, 'button[aria-label^="Effort: "]'],
      },
      {
        // Fast mode and the auto-compact window in the picker's footer, Ultracode in the effort submenu.
        name: 'composer-ultracode',
        route: composerRoute('composer-queued'),
        fullPage: false,
        clicks: [MODEL_PILL, 'button[aria-label^="Effort: "]'],
      },
      {
        name: 'composer-fast-mode-tooltip',
        route: composerRoute('composer-queued'),
        viewports: ['desktop'],
        fullPage: false,
        clicks: [MODEL_PILL],
        hover: 'button[aria-label="Fast mode"]',
      },
      {
        name: 'composer-approval',
        route: composerRoute('composer-codex'),
        viewports: ['desktop'],
        fullPage: false,
        clicks: ['button[aria-label^="Approval mode: "]'],
      },
      {
        name: 'create-session-picker',
        route: '/chat/new',
        fullPage: false,
        clicks: [MODEL_PILL],
      },
      {
        name: 'composer-picker-long-search',
        route: composerRoute('composer-queued'),
        fullPage: false,
        clicks: [MODEL_PILL],
        fills: LONG_SEARCH,
        waitForAfter: 'text=No agent or model matches your search.',
      },
      {
        name: 'create-session-picker-long-search',
        route: '/chat/new',
        fullPage: false,
        clicks: [MODEL_PILL],
        fills: LONG_SEARCH,
        waitForAfter: 'text=No agent or model matches your search.',
      },
      {
        name: 'mobile-composer-queued',
        mockup: 'V2MobileSession.html',
        route: composerRoute('composer-queued'),
        viewports: ['mobile'],
        fullPage: false,
      },
      {
        name: 'mobile-composer-picker',
        route: composerRoute('composer-queued'),
        viewports: ['mobile'],
        fullPage: false,
        clicks: [MODEL_PILL],
      },
      {
        name: 'mobile-composer-effort',
        route: composerRoute('composer-codex'),
        viewports: ['mobile'],
        fullPage: false,
        clicks: [MODEL_PILL, 'button[aria-label^="Effort: "]'],
      },
      {
        name: 'mobile-composer-approval',
        route: composerRoute('composer-codex'),
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['button[aria-label^="Approval mode: "]'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
