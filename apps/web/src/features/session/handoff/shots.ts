import type { ShotGroup } from '../../../../scripts/shots';
import {
  acceptedHandoffSessionId,
  handoffSessionId,
  pausedHandoffSessionId,
} from '../../../../test/fixtures/v2/session/handoff/fixtures';
import { agentAccountsSample } from '../../agent-accounts/fixtures';

const route = `/sessions/${handoffSessionId}`;
const ready = { route, fullPage: false, waitFor: 'section[aria-label="Session handoff"]' } as const;
const accept = {
  ...ready,
  clicks: ['button:has-text("Accept")'],
  waitForAfter: '[role="dialog"]:has-text("Accept handoff")',
} as const;

export default [
  {
    order: 44,
    shots: [
      {
        ...ready,
        route: `/sessions/${pausedHandoffSessionId}`,
        name: 'handoff-sender',
        mock: { handoff: 'sender' },
        waitFor: 'p:has-text("Read-only session. Prompts are paused during the handoff.")',
      },
      { ...ready, name: 'handoff-recipient', mock: { handoff: 'recipient' } },
      { ...ready, name: 'handoff-pausing', mock: { handoff: 'pausing' } },
      { ...ready, name: 'handoff-switching', mock: { handoff: 'switching' } },
      { ...ready, name: 'handoff-long', mock: { handoff: 'long' } },
      {
        route: `/sessions/${acceptedHandoffSessionId}`,
        fullPage: false,
        name: 'handoff-accepted',
        waitFor: 'p:has-text("The branch is ready for one more pass through the checks.")',
      },
      { ...accept, name: 'handoff-accept', mock: { handoff: 'recipient' } },
      {
        ...accept,
        name: 'handoff-server-credential',
        mock: { handoff: 'server-credential' },
        waitForAfter: 'p:has-text("organization’s model connection")',
      },
      {
        ...accept,
        name: 'handoff-no-account',
        mock: { handoff: 'recipient', agentAccounts: { ...agentAccountsSample, accounts: [] } },
        waitForAfter: 'a:has-text("connect one in Settings")',
      },
      {
        route,
        fullPage: false,
        name: 'handoff-request',
        clicks: [
          'button[aria-label="Session actions"]',
          '[role="menuitem"]:has-text("Hand off")',
          'button:has-text("Hand off to a teammate")',
        ],
        waitForAfter: 'select:has(option:has-text("teammate@example.test"))',
      },
    ],
  },
] satisfies readonly ShotGroup[];
