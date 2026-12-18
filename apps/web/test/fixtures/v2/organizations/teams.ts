import {
  organizationTeamsPath,
  ProjectAccessSchema,
  parseSessionEvent,
  SESSION_SCOPED_READ_ACTIONS,
  SessionDetailSchema,
  ResourceTeamsSchema,
  TeamImpactSchema,
  TeamListSchema,
} from '@app/protocol';
import type { FixtureContribution, SessionStreamFixture } from '../contracts.ts';
import { json } from '../responses.ts';
import { account } from '../auth/account.ts';
import { sharedSessionPath, sharedSessionStreams } from '../session/people.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { team } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Team settings and sharing data for the Teams screenshots. */
    teamSharing?: boolean;
  }
}

const sessionId = sharedSessionPath('owner').split('/').at(-1)!;

/** A populated organization team directory. */
export const teamDirectory = TeamListSchema.parse({
  canManage: true,
  teams: [
    {
      id: fixtureId(95, 1),
      name: 'Design',
      members: [
        { id: fixtureId(1, 25), name: 'Alex Morgan', addedAt: fixtureTime(0) },
        { id: fixtureId(1, 26), name: 'Sam Rivera', addedAt: fixtureTime(1) },
      ],
      grants: [
        { resourceId: project.id, kind: 'project', name: project.name, access: 'member' },
        { resourceId: sessionId, kind: 'session', name: 'Update the star trails', access: 'write' },
      ],
    },
    { id: fixtureId(95, 2), name: 'Documentation and accessibility', members: [], grants: [] },
  ],
});

/** A project loss and a session downgrade for a team member. */
export const sampleTeamImpact = TeamImpactSchema.parse({
  people: [
    {
      id: teamDirectory.teams[0]!.members[0]!.id,
      name: 'Alex Morgan',
      resources: [
        {
          resourceId: project.id,
          kind: 'project',
          name: project.name,
          before: 'write',
          after: null,
        },
        {
          resourceId: sessionId,
          kind: 'session',
          name: 'Update the star trails',
          before: 'write',
          after: 'watch',
        },
      ],
    },
  ],
});

const projectSharing = ResourceTeamsSchema.parse({
  canManage: true,
  candidates: teamDirectory.teams.map(({ id, name }) => ({ id, name })),
  grants: [{ id: teamDirectory.teams[0]!.id, name: 'Design', access: 'member' }],
  via: [{ id: teamDirectory.teams[0]!.id, name: 'Design', access: 'member' }],
});
const sessionSharing = ResourceTeamsSchema.parse({
  ...projectSharing,
  grants: [{ ...projectSharing.grants[0], access: 'write' }],
  via: [{ ...projectSharing.via[0], access: 'write' }],
});
const empty = ResourceTeamsSchema.parse({ canManage: false, candidates: [], grants: [], via: [] });

/** Session a viewer can reach through a team while the project remains private. */
export const scopedTeamSessionPath = `/sessions/${fixtureId(95, 10)}`;

/** Session in which the current account writes as a team member. */
export const teamWriterSessionPath = `/sessions/${fixtureId(95, 11)}`;

function teamSession(route: string, canWrite: boolean): SessionStreamFixture {
  const base = sharedSessionStreams()[sessionId]!;
  const id = route.split('/').at(-1)!;
  const author = { id: account.id, name: 'Alex Morgan' };
  const sharedTeam = { ...sessionSharing.grants[0]!, access: canWrite ? 'write' : 'watch' };
  return {
    status: SessionDetailSchema.parse({
      ...base.status,
      id,
      ownerId: fixtureId(95, 12),
      canWrite,
      writeDeniedReason: canWrite ? undefined : 'not_collaborator',
      people: {
        owner: { id: fixtureId(95, 12), name: 'Jamie Chen' },
        collaborators: [],
        canManage: false,
        teams: [sharedTeam],
        readAccess: SESSION_SCOPED_READ_ACTIONS,
      },
      promptAuthors: canWrite ? [author] : [],
      multipleWriters: canWrite,
    }),
    events: base.events.map((event) =>
      parseSessionEvent({
        ...event,
        sessionId: id,
        ...(canWrite && event.type === 'user.message'
          ? { payload: { ...event.payload, authorId: author.id } }
          : {}),
      }),
    ),
  };
}

export default {
  sessionStreams: () => {
    const watch = teamSession(scopedTeamSessionPath, false);
    const write = teamSession(teamWriterSessionPath, true);
    return { [watch.status.id]: watch, [write.status.id]: write };
  },
  samples: [
    { name: 'Organization teams', schema: TeamListSchema, value: teamDirectory },
    { name: 'Team removal impact', schema: TeamImpactSchema, value: sampleTeamImpact },
    { name: 'Project team grants', schema: ResourceTeamsSchema, value: projectSharing },
    { name: 'Session team grants', schema: ResourceTeamsSchema, value: sessionSharing },
    { name: 'Empty team sharing', schema: ResourceTeamsSchema, value: empty },
  ],
  routes: [
    {
      method: 'GET',
      path: organizationTeamsPath(team.id),
      respond: () => json(200, teamDirectory),
    },
    {
      method: 'GET',
      path: /\/api\/organizations\/[^/]+\/teams\/[^/]+\/impact$/,
      respond: () => json(200, sampleTeamImpact),
    },
    {
      method: 'GET',
      path: /^\/api\/(projects|sessions)\/[^/]+\/teams$/,
      respond: (_request, options, match) =>
        json(
          200,
          options.teamSharing ? (match[1] === 'projects' ? projectSharing : sessionSharing) : empty,
        ),
    },
    {
      method: 'GET',
      path: `/api/projects/${project.id}/access`,
      respond: (_request, options) =>
        json(
          200,
          options.projectAccess ??
            ProjectAccessSchema.parse({
              visibility: 'private',
              creatorId: options.organizationAccount?.id ?? fixtureId(1, 1),
              canManage: true,
              members: [],
            }),
        ),
    },
  ],
} satisfies FixtureContribution;
