import {
  CurrentHandoffSchema,
  HandoffReceiverSchema,
  HandoffRequestSchema,
  SessionDetailSchema,
  parseSessionEvent,
} from '@app/protocol';
import { account } from '../../auth/account.ts';
import type { FixtureContribution } from '../../contracts.ts';
import { error, json } from '../../responses.ts';
import { fixtureId } from '../../shared/ids.ts';
import { sessionDetail, sessionEvents, workerBySlug } from '../../shared/sessions.ts';

declare module '../../contracts.ts' {
  interface MockApiOptions {
    /** Invitation scenario for handoff screenshots and component tests. */
    handoff?:
      | 'sender'
      | 'recipient'
      | 'server-credential'
      | 'pausing'
      | 'switching'
      | 'long'
      | 'empty'
      | 'error';
  }
}

/** Teammate used by the handoff scenarios. */
export const handoffTeammate = HandoffReceiverSchema.parse({
  id: fixtureId(92, 1),
  email: 'teammate@example.test',
});

/** Paused invitation received by the signed-in user. */
export const receivedHandoff = HandoffRequestSchema.parse({
  handoffId: fixtureId(92, 3),
  fromUserId: handoffTeammate.id,
  fromEmail: handoffTeammate.email,
  actorId: handoffTeammate.id,
  actorEmail: handoffTeammate.email,
  toUserId: account.id,
  toEmail: account.email,
  note: 'The branch is ready for one more pass through the checks.',
  state: 'pending',
  expiresAt: '2026-12-19T10:00:00.000Z',
  driver: 'claude-code',
  paused: true,
  ready: false,
});

/** Paused invitation sent by the signed-in user. */
export const sentHandoff = HandoffRequestSchema.parse({
  ...receivedHandoff,
  fromUserId: account.id,
  fromEmail: account.email,
  actorId: account.id,
  actorEmail: account.email,
  toUserId: handoffTeammate.id,
  toEmail: handoffTeammate.email,
});

/** Ready worker with explicit ownership for screenshots. */
export const handoffSessionId = fixtureId(92, 40);
/** Worker whose handoff was accepted and appears in the timeline. */
export const acceptedHandoffSessionId = fixtureId(92, 41);
/** Worker whose composer is paused by an open handoff. */
export const pausedHandoffSessionId = fixtureId(92, 43);
const source = workerBySlug('star-trails');
const accepted = parseSessionEvent({
  seq: source.summary.lastSeq + 1,
  ts: source.summary.updatedAt,
  type: 'session.handoff',
  payload: {
    ...receivedHandoff,
    action: 'accepted',
    commandId: fixtureId(92, 42),
    actorId: account.id,
    actorEmail: account.email,
  },
});

export default {
  sessionStreams: () => ({
    [handoffSessionId]: {
      status: SessionDetailSchema.parse({
        ...sessionDetail(source),
        id: handoffSessionId,
        ownerId: account.id,
      }),
      events: sessionEvents(source),
    },
    [acceptedHandoffSessionId]: {
      status: SessionDetailSchema.parse({
        ...sessionDetail(source),
        id: acceptedHandoffSessionId,
        ownerId: account.id,
        lastSeq: accepted.seq,
      }),
      events: [...sessionEvents(source), accepted],
    },
    [pausedHandoffSessionId]: {
      status: SessionDetailSchema.parse({
        ...sessionDetail(source),
        id: pausedHandoffSessionId,
        ownerId: account.id,
        canWrite: false,
        writeDeniedReason: 'handoff_pending',
      }),
      events: sessionEvents(source),
    },
  }),
  samples: [
    { name: 'received handoff', schema: HandoffRequestSchema, value: receivedHandoff },
    { name: 'sent handoff', schema: HandoffRequestSchema, value: sentHandoff },
    { name: 'no handoff', schema: CurrentHandoffSchema, value: { request: null } },
  ],
  routes: [
    {
      method: 'GET',
      path: /^\/api\/sessions\/([^/]+)\/handoff\/request$/,
      respond: (_request, options, match) => {
        if (
          match[1] !== handoffSessionId &&
          match[1] !== pausedHandoffSessionId &&
          match[1] !== source.summary.id
        )
          return json(200, { request: null });
        const request = {
          sender: sentHandoff,
          recipient: receivedHandoff,
          'server-credential': { ...receivedHandoff, usesServerCredentials: true },
          pausing: { ...receivedHandoff, paused: false },
          switching: { ...receivedHandoff, state: 'accepted' },
          long: {
            ...receivedHandoff,
            note: 'Please inspect the branch and rerun the tests. '.repeat(24),
          },
          empty: null,
          error: null,
        }[options.handoff ?? 'empty'];
        return json(200, CurrentHandoffSchema.parse({ request }));
      },
    },
    {
      method: 'GET',
      path: /^\/api\/sessions\/([^/]+)\/handoff\/receivers$/,
      respond: (_request, options) =>
        options.handoff === 'error'
          ? error(503, 'Unavailable', 'Could not load teammates')
          : json(200, options.handoff === 'empty' ? [] : [handoffTeammate]),
    },
  ],
} satisfies FixtureContribution;
