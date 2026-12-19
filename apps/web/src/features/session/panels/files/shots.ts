import type { ShotGroup } from '../../../../../scripts/shots';
import {
  fixtureSessionPath,
  workerBySlug,
} from '../../../../../test/fixtures/v2/shared/sessions.ts';

/**
 * `localStorage` entries that open the side panel on the Files tab with some
 * folders expanded (the shape `files-view.ts` stores).
 *
 * @param slug - Fixture slug.
 * @param expanded - Expanded folder paths.
 * @returns The entries.
 */
function filesPanel(slug: string, expanded: readonly string[] = []): Record<string, string> {
  const id = workerBySlug(slug).summary.id;
  return {
    'shell.sidePanelTab': '"files"',
    'shell.sidePanelOpen': 'true',
    'files.expanded': JSON.stringify({ [id]: { paths: expanded, at: 1 } }),
  };
}

/**
 * Selector of a files tree row.
 *
 * @param name - The row's accessible name ("README.md, modified").
 * @returns The Playwright selector.
 */
function fileRow(name: string): string {
  return `[role="treeitem"][aria-label="${name}"]`;
}

const changesTab = 'button[role="tab"]:text-is("Changes")';
const openPatch = 'button[aria-label="Diff for src/dispatch.ts"]';
/**
 * Builds the review and stale screenshots for one viewport.
 * @param mobile - Whether to open the panel sheet before selecting Changes.
 * @returns The shots for the selected layout.
 */
function changesShots(mobile: boolean) {
  const prefix = mobile ? 'mobile' : 'worker';
  const base = {
    route: fixtureSessionPath('sleigh-bus'),
    viewports: [mobile ? 'mobile' : 'desktop'],
    fullPage: false,
    storage: filesPanel('sleigh-bus'),
    clicks: [
      ...(mobile ? ['button[aria-label="Show the session panel"]'] : []),
      changesTab,
      openPatch,
    ],
  } as const;
  return [
    {
      ...base,
      name: `${prefix}-changes`,
      waitForAfter: '[aria-label="Unified diff for src/dispatch.ts"]',
    },
    {
      ...base,
      name: `${prefix}-changes-thread`,
      mock: { workspaceReviewDiscussion: 'inline' },
      waitForAfter: 'article[aria-label^="Review thread on"]',
    },
    {
      ...base,
      name: `${prefix}-changes-outdated`,
      mock: { workspaceReviewDiscussion: 'outdated' },
      waitForAfter: 'section[aria-label="Outdated"]',
    },
    {
      ...base,
      name: `${prefix}-changes-ask`,
      clicks: [
        ...base.clicks,
        'button[aria-label="Select new line 5"]',
        'button:text-is("Ask the agent about this selection")',
      ],
      waitForAfter: '[role="dialog"]',
    },
    {
      ...base,
      name: `${prefix}-changes-stale`,
      mock: { workspaceReviewStale: true },
      waitForAfter: 'text=Workspace changed',
    },
  ];
}

export default [
  {
    order: 60,
    shots: [
      ...changesShots(false),
      // A turn's diff in the center pane (the files card's Review, a file row), and on phones.
      {
        name: 'turn-diff',
        route: `${fixtureSessionPath('sleigh-bus')}/changes/src/dispatch.ts`,
        fullPage: false,
        waitFor: '[aria-label="Unified diff for src/dispatch.ts"]',
      },
      {
        name: 'turn-changes',
        route: `${fixtureSessionPath('sleigh-bus')}/changes`,
        viewports: ['desktop'],
        fullPage: false,
        waitFor: 'section[aria-label="Changes"] button[aria-label^="Change scope"]',
      },
      // Files tab (desktop): the tree as in the mockup, previews, long names, empty and error states.
      {
        name: 'worker-files',
        mockup: 'V2WorkerFiles.html',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', ['challenges']),
        waitFor: fileRow('IDEAS.md, new'),
      },
      {
        name: 'worker-files-preview-text',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('sleigh-bus'),
        waitFor: fileRow('README.md, modified'),
        clicks: [fileRow('README.md, modified')],
      },
      {
        name: 'worker-files-preview-lua',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', ['tools']),
        waitFor: fileRow('can_dissector.lua'),
        clicks: [fileRow('can_dissector.lua')],
        waitForAfter: '.syntax-code .token.keyword',
      },
      {
        name: 'worker-files-preview-long-lines',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', ['challenges', 'challenges/stego_multi_cropped-out_qr']),
        waitFor: fileRow('solve.py'),
        clicks: [fileRow('solve.py')],
      },
      {
        name: 'worker-files-preview-truncated',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', [
          'challenges',
          'challenges/iot_multi_reindeer-tracker_qr',
          'challenges/iot_multi_reindeer-tracker_qr/broker',
        ]),
        waitFor: fileRow('capture.log'),
        clicks: [fileRow('capture.log')],
      },
      {
        name: 'worker-files-preview-binary',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', [
          'challenges',
          'challenges/forensics_medium_christmas-bauble_qr',
          'challenges/forensics_medium_christmas-bauble_qr/files',
        ]),
        waitFor: fileRow('bauble.png'),
        clicks: [fileRow('bauble.png')],
      },
      {
        name: 'worker-files-long-names',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', [
          'challenges',
          'challenges/osint_multi_speed-trap_qr',
          'challenges/osint_multi_speed-trap_qr/files',
          '.venv',
          'tools',
        ]),
        waitFor: fileRow('radar_capture_2026-12-08T07-42-13Z_plate-blurred_highres_final_v3.jpg'),
      },
      {
        name: 'worker-files-empty',
        route: fixtureSessionPath('challenge-list'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('challenge-list'),
        waitFor: 'text=No files yet',
      },
      {
        name: 'worker-files-error',
        route: fixtureSessionPath('santa-badge'),
        viewports: ['desktop'],
        fullPage: false,
        storage: filesPanel('santa-badge'),
        waitFor: 'text=The runner did not answer',
      },
    ],
  },
  {
    order: 100,
    shots: [
      ...changesShots(true),
      {
        name: 'mobile-files',
        mockup: 'V2MobilePanel.html',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['mobile'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', ['challenges']),
        clicks: ['button[aria-label="Show the session panel"]'],
      },
      {
        name: 'mobile-files-preview',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['mobile'],
        fullPage: false,
        storage: filesPanel('sleigh-bus'),
        clicks: ['button[aria-label="Show the session panel"]', fileRow('README.md, modified')],
      },
      {
        name: 'mobile-files-preview-lua',
        route: fixtureSessionPath('sleigh-bus'),
        viewports: ['mobile'],
        fullPage: false,
        storage: filesPanel('sleigh-bus', ['tools']),
        clicks: ['button[aria-label="Show the session panel"]', fileRow('can_dissector.lua')],
        waitForAfter: '.syntax-code .token.keyword',
      },
    ],
  },
] satisfies readonly ShotGroup[];
