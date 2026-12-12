import { BoardSchema, ProjectSchema, SessionSummarySchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { json } from '../responses.ts';
import { project } from '../shared/project.ts';
import { board } from '../shared/sessions.ts';
import { boardProjectStreams, emptyProject, stateWorkers, statesProject } from './data.ts';

export default {
  samples: [
    { name: 'cctf-2 board', schema: BoardSchema, value: board },
    { name: 'empty board project', schema: ProjectSchema, value: emptyProject },
    { name: 'board states project', schema: ProjectSchema, value: statesProject },
    {
      name: 'board state workers',
      schema: SessionSummarySchema.array(),
      value: stateWorkers.map(({ summary }) => summary),
    },
  ],
  projectStreams: boardProjectStreams,
  routes: [
    { method: 'GET', path: `/api/projects/${project.id}/board`, respond: () => json(200, board) },
    // Reachable by id, absent from the project list.
    ...[emptyProject, statesProject].map((fixture) => ({
      method: 'GET',
      path: `/api/projects/${fixture.id}`,
      respond: () => json(200, fixture),
    })),
  ],
} satisfies FixtureContribution;
