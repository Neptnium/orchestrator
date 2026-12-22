import { presenceSessionPath } from '../../../test/fixtures/v2/session/presence/data.ts';
import { sharedSessionPath } from '../../../test/fixtures/v2/session/people.ts';
import type { ShotGroup } from '../../../scripts/shots';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions.ts';

const SESSION_RENAME_ROUTE = fixtureSessionPath('santa-badge');
const SESSION_RENAME_TRIGGER = 'header button[aria-label^="Rename session:"]';
const SESSION_RENAME_INPUT = 'input[aria-label="Rename session"]';
const ROW_ACTIONS = `nav li:has(a[href="${SESSION_RENAME_ROUTE}"]) button[aria-haspopup="menu"]`;
const RENAME_MENU_ITEM = '[role="menuitem"]:has-text("Rename")';

function doubleClickSessionTitle(): void {
  const timer = setInterval(() => {
    const title = document.querySelector('header button[aria-label^="Rename session:"]');
    if (title === null) return;
    clearInterval(timer);
    title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
  }, 50);
}

function showSessionPalette(): void {
  const timer = setInterval(() => {
    if (document.querySelector('header button[aria-label^="Rename session:"]') === null) return;
    clearInterval(timer);
    const mac = /mac|iphone|ipad/i.test(navigator.userAgent);
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', ctrlKey: !mac, metaKey: mac, bubbles: true }),
    );
  }, 50);
}

export default [
  {
    order: 31,
    shots: [
      {
        name: 'rename-sidebar',
        route: '/',
        viewports: ['desktop'],
        fullPage: false,
        clicks: [ROW_ACTIONS, RENAME_MENU_ITEM],
        waitForAfter: `nav ${SESSION_RENAME_INPUT}`,
      },
      {
        name: 'rename-sidebar-touch',
        route: '/',
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['button[aria-label="Open navigation"]', ROW_ACTIONS, RENAME_MENU_ITEM],
        waitForAfter: `nav ${SESSION_RENAME_INPUT}`,
      },
      {
        name: 'rename-tab',
        route: SESSION_RENAME_ROUTE,
        viewports: ['desktop'],
        fullPage: false,
        initScript: doubleClickSessionTitle,
        waitFor: `header ${SESSION_RENAME_INPUT}`,
      },
      {
        name: 'rename-tab-touch',
        route: SESSION_RENAME_ROUTE,
        viewports: ['mobile'],
        fullPage: false,
        clicks: [SESSION_RENAME_TRIGGER],
        waitForAfter: `header ${SESSION_RENAME_INPUT}`,
      },
      {
        name: 'rename-palette',
        route: SESSION_RENAME_ROUTE,
        fullPage: false,
        initScript: showSessionPalette,
        waitFor: '[aria-label="Command palette"] [role="option"]:has-text("Rename session")',
      },
    ],
  },
  {
    order: 30,
    shots: [
      { name: 'home', route: '/', fullPage: false },
      {
        // The approval menu of a Claude Code session: Auto is the default, and
        // in Auto Claude Code decides which actions are safe.
        name: 'session-approval-menu',
        route: fixtureSessionPath('elf-run'),
        waitFor: 'button[aria-label^="Approval mode"]',
        clicks: ['button[aria-label^="Approval mode"]'],
        fullPage: false,
      },
      {
        name: 'session-shared-composer',
        route: presenceSessionPath,
        mock: { sessionPresence: 'takeover' },
        waitFor: 'button:has-text("Take over")',
        fullPage: false,
      },
      {
        name: 'session-shared-composer-held',
        route: presenceSessionPath,
        mock: { sessionPresence: 'held' },
        waitFor: 'textarea[readonly]',
        fullPage: false,
      },
      { name: 'shared-session-viewer', route: sharedSessionPath('viewer'), fullPage: false },
      {
        name: 'shared-session-people',
        route: sharedSessionPath('owner'),
        viewports: ['desktop'],
        fullPage: false,
        clicks: ['button:has-text("Invite")'],
      },
      {
        name: 'shared-session-people-mobile',
        route: sharedSessionPath('owner'),
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['button[aria-label="Show the session panel"]', 'button:has-text("Invite")'],
      },
      // Session page, desktop: working, waiting for a permission answer, idle.
      {
        name: 'worker-info-working',
        mockup: 'V2WorkerInfo.html',
        route: fixtureSessionPath('elf-run'),
        viewports: ['desktop'],
        fullPage: false,
      },
      {
        name: 'worker-info-permission',
        mockup: 'V2Conversation.html',
        route: fixtureSessionPath('toy-debug-port'),
        viewports: ['desktop'],
        fullPage: false,
      },
      {
        name: 'worker-info-idle',
        mockup: 'V2Panels.html',
        route: fixtureSessionPath('star-trails'),
        viewports: ['desktop'],
        fullPage: false,
      },
      // Sidebar expanded (home) and collapsed (session page).
      {
        name: 'navigation-expanded',
        route: '/',
        viewports: ['desktop'],
        fullPage: false,
        mockup: 'V2Navigation.html',
      },
      {
        name: 'navigation-collapsed',
        route: fixtureSessionPath('elf-run'),
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidebarOpen': 'false' },
      },
    ],
  },
  {
    order: 70,
    shots: [
      // Phone: session page, navigation drawer, side panel sheet.
      {
        name: 'mobile-session',
        mockup: 'V2MobileSession.html',
        route: fixtureSessionPath('elf-run'),
        viewports: ['mobile'],
        fullPage: false,
      },
      {
        name: 'mobile-drawer',
        mockup: 'V2MobileBoard.html',
        route: fixtureSessionPath('elf-run'),
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['a[aria-label="Back to sessions"]', 'button[aria-label="Open navigation"]'],
      },
      {
        name: 'mobile-panel',
        mockup: 'V2MobilePanel.html',
        route: fixtureSessionPath('elf-run'),
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['button[aria-label="Show the session panel"]'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
