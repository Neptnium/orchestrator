import type { ShotGroup } from '../../../../scripts/shots';
import { beforeRecoverySessionId, recoverySessionId } from './fixtures';

const storage = { 'shell.sidePanelOpen': 'false' };

const band = {
  storage,
  route: `/sessions/${recoverySessionId}`,
  fullPage: false,
  waitFor: '[data-testid="agent-recovery-band"]',
} as const;

export default [
  {
    order: 43,
    shots: [
      {
        name: 'agent-recovery-before',
        storage,
        route: `/sessions/${beforeRecoverySessionId}`,
        fullPage: false,
        waitFor: 'p:has-text("Summarize the changes in the last commit.")',
      },
      { ...band, name: 'agent-recovery-owner', waitFor: 'button:has-text("Sign in again")' },
      {
        ...band,
        name: 'agent-recovery-collaborator',
        mock: { recoveryState: 'collaborator' },
        waitFor: 'p:has-text("Ask Alex Chen")',
      },
      {
        ...band,
        name: 'agent-recovery-connected',
        mock: { recoveryState: 'connected' },
        waitFor: 'button:has-text("Retry")',
      },
      {
        ...band,
        name: 'agent-recovery-sign-in',
        waitFor: 'button:has-text("Sign in again")',
        clicks: ['button:has-text("Sign in again")'],
        waitForAfter: '[role="dialog"]:has-text("Reconnect Claude work account")',
      },
    ],
  },
] satisfies readonly ShotGroup[];
