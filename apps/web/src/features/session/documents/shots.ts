import type { ShotGroup } from '../../../../scripts/shots';
import { fixtureSessionPath, workerBySlug } from '../../../../test/fixtures/v2/shared/sessions.ts';

/**
 * Opens the side panel on a tab, the Files tree with some folders expanded.
 *
 * @param tab - Panel tab id.
 * @param expanded - Expanded folders of the sleigh-bus workspace.
 * @returns The `localStorage` entries.
 */
function panel(tab: 'files' | 'info', expanded: readonly string[] = []): Record<string, string> {
  return {
    'shell.sidePanelTab': JSON.stringify(tab),
    'shell.sidePanelOpen': 'true',
    'files.expanded': JSON.stringify({
      [workerBySlug('sleigh-bus').summary.id]: { paths: expanded, at: 1 },
    }),
  };
}

const bauble = fixtureSessionPath('christmas-bauble');
const sleigh = fixtureSessionPath('sleigh-bus');

/** Files, the pull request and the issue in the center pane (`documents/`). */
export default [
  {
    order: 46,
    shots: [
      {
        // The four pull request states and the three issue states (dark).
        name: 'gh1-status-dark',
        route: bauble,
        fullPage: false,
        mock: { documentStates: true },
        storage: { 'shell.sidePanelOpen': 'false' },
        waitFor: 'a[aria-label^="Merged pull request #13"] >> visible=true',
      },
      {
        // The four pull request states and the three issue states (light).
        name: 'gh1-status-light',
        route: bauble,
        fullPage: false,
        mock: { documentStates: true },
        storage: { 'shell.sidePanelOpen': 'false' },
        waitFor: 'a[aria-label^="Merged pull request #13"] >> visible=true',
        initScript: () => {
          // Before the page's scripts, <html> may not exist yet.
          document.addEventListener(
            'DOMContentLoaded',
            () => {
              document.documentElement.setAttribute('data-theme', 'light');
            },
            { once: true },
          );
        },
      },
      {
        // The message of the end-to-end test's policy step, under the deployed
        // server's headers: a shot that fails when the drawn diagram is not
        // drawn, the refused one is not refused, or the page's policy refuses
        // anything the application did.
        name: 'policy-message',
        route: bauble,
        viewports: ['desktop'],
        fullPage: false,
        mock: { policyMessage: true },
        strictPolicy: true,
        storage: { 'shell.sidePanelOpen': 'false' },
        waitForAfter:
          'main:has([role="note"][aria-label="Note"]):has(.katex)' +
          ':has([data-rich="ready"] iframe[title="Diagram"]):has([data-rich="failed"] pre)',
      },
      {
        name: 'document-beamvoice-pr-chip',
        route: bauble,
        viewports: ['desktop'],
        fullPage: false,
        mock: { beamVoiceLinks: true },
        storage: { 'shell.sidePanelOpen': 'false' },
        hover: 'a[href="https://github.com/Beam-Voice/BeamVoice-Server/pull/3"]',
        waitForAfter: 'a:has-text("Open on GitHub")',
      },
      {
        name: 'document-beamvoice-issue-chip',
        route: bauble,
        viewports: ['desktop'],
        fullPage: false,
        mock: { beamVoiceLinks: true },
        storage: { 'shell.sidePanelOpen': 'false' },
        hover: 'a[href="https://github.com/Beam-Voice/BeamVoice-Server/issues/2"]',
        waitForAfter: 'a:has-text("Open on GitHub")',
      },
      {
        name: 'document-beamvoice-phone-chip',
        route: bauble,
        viewports: ['mobile'],
        fullPage: false,
        mock: { beamVoiceLinks: true },
        storage: { 'shell.sidePanelOpen': 'false' },
        clicks: ['button[aria-label="Preview issue #2"]'],
        waitForAfter: 'a:has-text("Open on GitHub")',
      },
      {
        name: 'document-file-markdown',
        route: `${sleigh}/files/README.md`,
        fullPage: false,
        storage: panel('files'),
        waitForAfter: 'section[aria-label="File README.md"] h2',
      },
      {
        name: 'document-file-source',
        route: `${sleigh}/files/.github/workflows/ci.yml?line=6`,
        viewports: ['desktop'],
        fullPage: false,
        storage: panel('files', ['.github', '.github/workflows']),
        waitForAfter: '.syntax-code .token',
      },
      {
        name: 'document-file-binary',
        route: `${sleigh}/files/challenges/forensics_medium_christmas-bauble_qr/files/bauble.png`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
      },
      {
        name: 'document-pull-request',
        route: `${bauble}/pull/94`,
        fullPage: false,
        storage: panel('info'),
        waitForAfter: 'section[aria-label="Pull request #94"] h2',
      },
      {
        name: 'document-repository-pull-request',
        route: `${bauble}/pull/3`,
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        waitForAfter: 'section[aria-label="Pull request #3"] h2',
      },
      {
        name: 'document-repository-issue',
        route: `${bauble}/issues/2`,
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        waitForAfter: 'section[aria-label="Issue #2"] h2',
      },
      {
        name: 'document-pull-request-files',
        route: `${bauble}/pull/94`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        clicks: ['section button:has-text("Files 3")'],
      },
      {
        name: 'document-pull-request-error',
        route: `${bauble}/pull/94`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        mock: { documentPullRequest: 'error' },
        waitForAfter: 'section[aria-label="Pull request #94"] [role="alert"]',
      },
      {
        name: 'document-issue',
        route: `${bauble}/issues/41`,
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        waitForAfter: 'section[aria-label="Comments"] li',
      },
      {
        // Every element of GitHub-flavoured Markdown (the top of the document).
        name: 'document-issue-markdown',
        route: `${bauble}/issues/41`,
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        mock: { documentIssue: 'markdown' },
        waitForAfter: 'section[aria-label="Description"] h2',
      },
      {
        name: 'document-issue-long',
        route: `${bauble}/issues/41`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        mock: { documentIssue: 'long' },
        waitForAfter: 'section[aria-label="Comments"]',
      },
      {
        name: 'document-issue-error',
        route: `${bauble}/issues/41`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        mock: { documentIssue: 'error' },
        waitForAfter: '[role="alert"]',
      },
    ],
  },
] satisfies readonly ShotGroup[];
