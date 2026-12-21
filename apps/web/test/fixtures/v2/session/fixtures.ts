import { SessionSummarySchema, type EventsPage } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { archivedPersonalSession } from '../projects/archive-data.ts';
import { error, json, noContent, noRoute } from '../responses.ts';
import { archivedWorkers, sessionDetail, sessionEvents, workers } from '../shared/sessions.ts';
import { collaboratorCandidate, sharedSessionStreams } from './people.ts';
import { beamVoiceSessionDetail, issueSessionId } from './documents/data.ts';
import { createdSession, patchedSession } from './mutations.ts';
import { sessionEndpoint } from './route.ts';

/** All workers and the archived session, in fixture order. */
const sampleWorkers = [...workers, ...archivedWorkers];

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Include a personal archived session alongside the project archive fixture. */
    personalArchive?: boolean;
    /** Return an empty list for active project-less sessions. */
    emptyPersonalSessions?: boolean;
    /** Refuse a session creation request to show an error on the chat page. */
    chatCreateError?: boolean;
  }
}

export default {
  samples: [
    {
      name: 'personal archived session',
      schema: SessionSummarySchema,
      value: archivedPersonalSession,
    },
    {
      name: 'worker summaries',
      schema: SessionSummarySchema.array(),
      value: sampleWorkers.map(({ summary }) => summary),
    },
  ],
  sessionStreams: () => ({
    ...sharedSessionStreams(),
    ...Object.fromEntries(
      sampleWorkers.map((fixture) => [
        fixture.summary.id,
        { status: sessionDetail(fixture), events: sessionEvents(fixture) },
      ]),
    ),
  }),
  routes: [
    {
      method: 'POST',
      path: '/api/sessions',
      respond: ({ body }, { chatCreateError }) =>
        chatCreateError
          ? error(503, 'Unavailable', 'The sandbox could not be started.')
          : json(201, createdSession(body)),
    },
    {
      method: 'GET',
      path: '/api/sessions',
      respond: ({ searchParams }, { personalArchive, emptyPersonalSessions }) => {
        // `projectId` is a project id or `none` (project-less sessions); newest first.
        const scope = searchParams.get('projectId');
        const archived = searchParams.get('archived') === 'true';
        const summaries = (archived ? archivedWorkers : workers).map(({ summary }) => summary);
        if (archived && personalArchive === true) summaries.push(archivedPersonalSession);
        if (!archived && scope === 'none' && emptyPersonalSessions === true) return json(200, []);
        const scoped = summaries
          .filter((summary) => scope === null || (summary.projectId ?? 'none') === scope)
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        return json(200, scoped);
      },
    },
    sessionEndpoint('GET', '', ({ status }, _request, _match, options) =>
      json(
        200,
        options.beamVoiceLinks === true && status.id === issueSessionId()
          ? beamVoiceSessionDetail()
          : status,
      ),
    ),
    sessionEndpoint('GET', /\/collaborators\/candidates/, () => json(200, [collaboratorCandidate])),
    sessionEndpoint('PATCH', '', ({ status }, { body }) => json(200, patchedSession(status, body))),
    sessionEndpoint('GET', /\/events/, (session, { searchParams }) => {
      const after = Number(searchParams.get('after') ?? '0');
      const limit = Number(searchParams.get('limit') ?? '500');
      const rest = session.events.filter((event) => event.seq > after);
      const events = rest.slice(0, limit);
      const page: EventsPage = {
        events,
        nextAfter: events.at(-1)?.seq ?? after,
        hasMore: rest.length > events.length,
      };
      return json(200, page);
    }),
    sessionEndpoint('POST', /\/stop/, ({ status }) =>
      json(202, { ...status, status: 'stopping', activity: 'stopping' }),
    ),
    sessionEndpoint('DELETE', '', ({ status }) =>
      ['stopped', 'crashed', 'failed'].includes(status.status)
        ? noContent()
        : error(409, 'Conflict', 'Stop the session before deleting it'),
    ),
    sessionEndpoint(undefined, /(?:\/.*)?/, (_session, request) => noRoute(request)),
  ],
} satisfies FixtureContribution;
