import type { ShotGroup } from '../../../../scripts/shots';
import { fixtureSessionPath } from '../../../../test/fixtures/v2/shared/sessions.ts';

export default [
  {
    order: 40,
    shots: [
      // Rich timeline (features/session/timeline), side panel closed: a working turn
      // (plan, grouped calls, running command, task strip), a finished one (turn
      // fold, files changed), and their expanded forms.
      {
        name: 'timeline-working',
        mockup: 'V2Conversation.html',
        route: fixtureSessionPath('santa-badge'),
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
      },
      {
        name: 'timeline-working-expanded',
        route: fixtureSessionPath('santa-badge'),
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        // The last click scrolls the cut output's "Show all" into view (and opens the edit below).
        clicks: [
          'button:has-text("Ran 4 tool calls")',
          'button:has-text("Ran python3 tools/shrink.py")',
          'button:has-text("Wrote challenge.toml")',
        ],
      },
      {
        name: 'timeline-finished',
        route: fixtureSessionPath('christmas-bauble'),
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
      },
      {
        name: 'timeline-finished-expanded',
        route: fixtureSessionPath('christmas-bauble'),
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        clicks: [
          'button:has-text("Worked for")',
          'button:has-text("Ran 2 tool calls")',
          'button:has-text("Listed sessions")',
          'button:has-text("Wrote r5.md")',
        ],
      },
      // A turn the user cancelled while a plan step was in progress: no spinner
      // left on the plan of the ended turn (speed-trap).
      {
        name: 'timeline-cancelled',
        mockup: 'V2Conversation.html',
        route: fixtureSessionPath('speed-trap'),
        viewports: ['desktop'],
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
      },
      {
        name: 'timeline-mobile-cancelled',
        mockup: 'V2MobileSession.html',
        route: fixtureSessionPath('speed-trap'),
        viewports: ['mobile'],
        fullPage: false,
      },
      {
        name: 'timeline-mobile',
        mockup: 'V2MobileSession.html',
        route: fixtureSessionPath('santa-badge'),
        viewports: ['mobile'],
        fullPage: false,
      },
      {
        name: 'timeline-mobile-finished',
        route: fixtureSessionPath('christmas-bauble'),
        viewports: ['mobile'],
        fullPage: false,
        clicks: ['button:has-text("Worked for")', 'button:has-text("Ran 2 tool calls")'],
      },
    ],
  },
] satisfies readonly ShotGroup[];
