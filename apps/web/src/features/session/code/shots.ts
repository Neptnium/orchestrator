import type { ShotGroup } from '../../../../scripts/shots';
import { fixtureSessionPath } from '../../../../test/fixtures/v2/shared/sessions.ts';

/** Syntax highlighting in chat: the finished turn ends with a fenced Lua block. */
export default [
  {
    order: 41,
    shots: [
      {
        name: 'chat-code-lua',
        route: fixtureSessionPath('christmas-bauble'),
        fullPage: false,
        storage: { 'shell.sidePanelOpen': 'false' },
        waitForAfter: '.syntax-code .token.keyword',
      },
    ],
  },
] satisfies readonly ShotGroup[];
