import { sharedSessionPath } from '../../../test/fixtures/v2/session/people.ts';
import type { ShotGroup } from '../../../scripts/shots';
import { fixtureSessionPath } from '../../../test/fixtures/v2/shared/sessions.ts';

export default [
  {
    order: 30,
    shots: [
      { name: 'home', route: '/', fullPage: false },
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
      {
        name: 'create-session',
        mockup: 'V2Settings-General.html',
        route: '/',
        fullPage: false,
        clicks: ['button[aria-label="New task"]'],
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
