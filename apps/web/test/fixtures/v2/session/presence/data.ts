import { SessionPresenceSchema, type SessionPresence } from '@app/protocol';
import { account } from '../../auth/account.ts';
import { FIXTURE_NOW, fixtureId } from '../../shared/ids.ts';
import { composerSessionBySlug } from '../composer/data.ts';

/** Scenario used by the shared composer and viewer avatar fixtures. */
export type PresenceScenario = 'available' | 'held' | 'takeover' | 'owned' | 'expired';

/** Existing session page used to compare the composer and header before and after presence. */
export const presenceSessionPath = `/sessions/${composerSessionBySlug('composer-queued').detail.id}`;

const alex = { userId: fixtureId(1, 21), name: 'Alex' };
const viewer = { userId: account.id, name: 'You' };

/**
 * Builds a typed presence snapshot for a browser fixture.
 * @param scenario - The current lease scenario.
 * @returns The viewers, writer and takeover eligibility.
 */
export function sessionPresenceFixture(scenario: PresenceScenario): SessionPresence {
  return SessionPresenceSchema.parse({
    viewers: [
      alex,
      viewer,
      { userId: fixtureId(1, 22), name: 'Benjamin with a long display name' },
      { userId: fixtureId(1, 23), name: 'Charlie' },
    ],
    sharedComposer: true,
    lease:
      scenario === 'available'
        ? null
        : {
            ...(scenario === 'owned' ? viewer : alex),
            active: scenario !== 'expired',
            expiresAt: new Date(
              Date.parse(FIXTURE_NOW) + (scenario === 'expired' ? -1 : 30_000),
            ).toISOString(),
          },
    canTakeOver: scenario === 'takeover' || scenario === 'expired',
    asOf: FIXTURE_NOW,
  });
}
