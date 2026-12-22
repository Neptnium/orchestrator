import type { ShotGroup } from '../../../scripts/shots';
import { MESSAGED_WORKER_ID } from '../../../test/fixtures/v2/orchestrator/data.ts';
import { project } from '../../../test/fixtures/v2/shared/project.ts';
import { INFO_SESSION_ID } from '../../../test/fixtures/v2/session/panels/info/data.ts';

/** The cctf-2 orchestrator's page. */
const ROUTE = `/projects/${project.id}/orchestrator`;

/** The worker chat with the orchestrator's messages. */
const WORKER_ROUTE = `/sessions/${MESSAGED_WORKER_ID}`;

/** The side panel closed, as the orchestrator chat mockup draws it. */
const PANEL_CLOSED = { 'shell.sidePanelOpen': 'false' };

export default [
  {
    order: 70,
    shots: [
      // Home (no orchestrator session yet), then a suggestion put in the composer.
      {
        name: 'orchestrator-home',
        mockup: 'V2OrchestratorHome.html',
        route: ROUTE,
        mock: { orchestrator: 'none' },
        fullPage: false,
        waitFor: 'text=What do you want to work on?',
      },
      {
        // The same picker as a running session, before the orchestrator starts.
        name: 'orchestrator-home-options',
        route: ROUTE,
        mock: { orchestrator: 'none' },
        fullPage: false,
        waitFor: 'text=What do you want to work on?',
        clicks: [
          'main button[aria-label^="Model:"]',
          'button[aria-label="Claude Code"]',
          'button[aria-label^="Effort: "]',
        ],
        waitForAfter: '[role="menuitemcheckbox"]',
      },
      {
        name: 'orchestrator-home-suggestion',
        route: ROUTE,
        mock: { orchestrator: 'none' },
        viewports: ['desktop'],
        fullPage: false,
        clicks: ['button:has-text("Add tests")'],
      },
      // The working orchestrator: three workers spawned in the running turn.
      {
        name: 'orchestrator-chat',
        mockup: 'V2OrchestratorChat.html',
        route: ROUTE,
        mock: { orchestrator: 'active' },
        viewports: ['desktop'],
        fullPage: false,
        storage: PANEL_CLOSED,
        waitFor: 'text=Awaiting review',
      },
      {
        name: 'orchestrator-workers',
        route: ROUTE,
        mock: { orchestrator: 'active' },
        fullPage: false,
        storage: PANEL_CLOSED,
        waitFor: 'button[aria-label="Workers"]',
        waitForAfter: '[role="dialog"] :text("Workspace prepared and the focused checks pass.")',
        clicks: ['button[aria-label="Workers"]'],
      },
      {
        name: 'worker-report-history',
        route: `/sessions/${INFO_SESSION_ID}`,
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"', 'shell.sidePanelOpen': 'true' },
        clicks: [
          'section[aria-label="Pull request"] h2 button',
          'section[aria-label="Session controls"] h2 button',
        ],
        waitForAfter: 'section[aria-label="Worker reports"] :text("The change is ready.")',
      },
      {
        name: 'mobile-worker-report-history',
        route: `/sessions/${INFO_SESSION_ID}`,
        viewports: ['mobile'],
        fullPage: false,
        storage: { 'shell.sidePanelTab': '"info"' },
        clicks: [
          'button[aria-label="Show the session panel"]',
          'section[aria-label="Pull request"] h2 button',
          'section[aria-label="Session controls"] h2 button',
        ],
        waitForAfter: 'section[aria-label="Worker reports"] :text("The change is ready.")',
      },
      {
        name: 'orchestrator-chat-collapsed',
        route: ROUTE,
        mock: { orchestrator: 'active' },
        viewports: ['desktop'],
        fullPage: false,
        storage: PANEL_CLOSED,
        waitFor: 'text=Awaiting review',
        clicks: ['button[aria-expanded="true"]:has-text("Spawned 3 agents") >> nth=-1'],
      },
      // The first turn opened: its tool lines, the archived and removed rows, the waiting worker.
      {
        name: 'orchestrator-chat-earlier',
        route: ROUTE,
        mock: { orchestrator: 'active' },
        viewports: ['desktop'],
        fullPage: false,
        storage: PANEL_CLOSED,
        waitFor: 'text=Removed',
        clicks: ['button:has-text("Worked for") >> nth=0'],
      },
      {
        name: 'orchestrator-chat-mobile',
        route: ROUTE,
        mock: { orchestrator: 'active' },
        viewports: ['mobile'],
        fullPage: false,
        waitFor: 'text=Awaiting review',
      },
      // A worker's chat: two messages of the orchestrator, the long one folded.
      {
        name: 'orchestrator-worker-message',
        mockup: 'V2MobileSession.html',
        route: WORKER_ROUTE,
        viewports: ['mobile'],
        fullPage: false,
        waitFor: 'text=Show more',
      },
      {
        name: 'orchestrator-worker-message-desktop',
        route: WORKER_ROUTE,
        viewports: ['desktop'],
        fullPage: false,
        storage: PANEL_CLOSED,
        waitFor: 'text=Show more',
      },
      // A server without the orchestrator routes (404), and a failing one.
      {
        name: 'orchestrator-unavailable',
        route: ROUTE,
        mock: { orchestrator: 'unavailable' },
        fullPage: false,
      },
      {
        name: 'orchestrator-error',
        route: ROUTE,
        mock: { orchestrator: 'failing' },
        viewports: ['desktop'],
        fullPage: false,
        // A server error is retried twice before the page says so.
        waitFor: 'text=could not be loaded',
      },
    ],
  },
] satisfies readonly ShotGroup[];
