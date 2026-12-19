import { SessionPresenceSchema } from '@app/protocol';
import type { FixtureContribution } from '../../contracts.ts';
import { error, json, noContent } from '../../responses.ts';
import { presenceSessionPath, sessionPresenceFixture, type PresenceScenario } from './data.ts';

declare module '../../contracts.ts' {
  interface MockApiOptions {
    /** Presence state for the shared composer fixture session. */
    sessionPresence?: PresenceScenario;
  }
}

const base = `/api${presenceSessionPath}`;
const viewer = new RegExp(`^${base}/presence/[^/]+$`);
const lease = new RegExp(`^${base}/composer-lease/[^/]+$`);

export default {
  samples: (['available', 'held', 'takeover', 'owned', 'expired'] as const).map((scenario) => ({
    name: `session presence ${scenario}`,
    schema: SessionPresenceSchema,
    value: sessionPresenceFixture(scenario),
  })),
  eventStreams: ({ sessionPresence }) =>
    sessionPresence === undefined
      ? {}
      : { [`${base}/presence/stream`]: [{ event: 'refresh', data: {} }] },
  routes: [
    {
      method: 'GET',
      path: `${base}/presence`,
      respond: (_request, { sessionPresence }) =>
        sessionPresence === undefined
          ? error(404, 'Not Found', 'No presence fixture')
          : json(200, sessionPresenceFixture(sessionPresence)),
    },
    { method: 'PUT', path: viewer, respond: () => noContent() },
    { method: 'DELETE', path: viewer, respond: () => noContent() },
    {
      method: 'PUT',
      path: lease,
      respond: () => json(200, sessionPresenceFixture('owned')),
      update: () => ({ sessionPresence: 'owned' }),
    },
    {
      method: 'DELETE',
      path: lease,
      respond: () => noContent(),
      update: () => ({ sessionPresence: 'available' }),
    },
    {
      method: 'POST',
      path: new RegExp(`^${base}/composer-lease/[^/]+/takeover$`),
      respond: () => json(200, sessionPresenceFixture('owned')),
      update: () => ({ sessionPresence: 'owned' }),
    },
  ],
} satisfies FixtureContribution;
