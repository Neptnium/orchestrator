import { parseSessionEvent, SessionDetailSchema, SessionPersonSchema } from '@app/protocol';
import { account } from '../auth/account.ts';
import type { SessionStreamFixture } from '../contracts.ts';
import { fixtureId } from '../shared/ids.ts';
import { sessionDetail, sessionEvents, workerBySlug } from '../shared/sessions.ts';

const ownerId = fixtureId(92, 1);
const viewerSession = fixtureId(92, 2);
const ownerSession = fixtureId(92, 3);
const collaborator = SessionPersonSchema.parse({ id: fixtureId(92, 4), name: 'Sam Rivera' });

/** Project reader shown in the invitation picker. */
export const collaboratorCandidate = SessionPersonSchema.parse({
  id: fixtureId(92, 5),
  name: 'Alex Morgan',
});

/**
 * Path to a shared session fixture.
 * @param access - Whether the signed-in viewer owns the session.
 * @returns The route to render.
 */
export function sharedSessionPath(access: 'viewer' | 'owner'): string {
  return `/sessions/${access === 'owner' ? ownerSession : viewerSession}`;
}

function sharedSession(canWrite: boolean): SessionStreamFixture {
  const fixture = workerBySlug('star-trails');
  const owner = { id: canWrite ? account.id : ownerId, name: 'Jamie Chen' };
  const id = canWrite ? ownerSession : viewerSession;
  const events = sessionEvents(fixture);
  const prompts = events.filter((event) => event.type === 'user.message');
  const first = prompts[0]?.seq;
  return {
    status: SessionDetailSchema.parse({
      ...sessionDetail(fixture),
      id,
      ownerId: owner.id,
      title: 'Update the star trails',
      canWrite,
      writeDeniedReason: canWrite ? undefined : 'not_collaborator',
      people: { owner, collaborators: [collaborator], canManage: canWrite },
      promptAuthors: [collaborator],
      multipleWriters: true,
    }),
    events: events.map((event) =>
      event.type === 'user.message' && event.seq === first
        ? parseSessionEvent({ ...event, payload: { ...event.payload, authorId: collaborator.id } })
        : event,
    ),
  };
}

/**
 * SSE fixtures for the session owner and read-only viewer working from the same history.
 * @returns Sessions indexed by id.
 */
export function sharedSessionStreams(): Record<string, SessionStreamFixture> {
  return { [ownerSession]: sharedSession(true), [viewerSession]: sharedSession(false) };
}
