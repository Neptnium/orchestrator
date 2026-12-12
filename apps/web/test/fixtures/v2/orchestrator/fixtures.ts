import { OrchestratorHomeSchema } from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { project } from '../shared/project.ts';
import { activeHome, emptyHome, orchestratorSessions, startedHome } from './data.ts';

/**
 * What `GET /api/projects/:id/orchestrator` answers for cctf-2: `none`, the
 * home (no session yet, the default); `active`, the working orchestrator's
 * chat; `started`, the session the home just created; `unavailable`, a 404
 * (a server without the orchestrator); `failing`, a 500.
 */
export type OrchestratorScenario = 'none' | 'active' | 'started' | 'unavailable' | 'failing';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** State of the cctf-2 orchestrator; `none` (the home) by default. */
    orchestrator?: OrchestratorScenario;
  }
}

/** Path of the orchestrator home of any project; the capture is the project id. */
const HOME_PATH = /^\/api\/projects\/([^/]+)\/orchestrator$/;

/**
 * The scenario of a request: null for a project other than cctf-2.
 *
 * @param options - Mock state.
 * @param match - The path's captures.
 * @returns The scenario, or null.
 */
function scenarioOf(
  options: Readonly<MockApiOptions>,
  match: readonly string[],
): OrchestratorScenario | null {
  if (decodeURIComponent(match[1] ?? '') !== project.id) return null;
  return options.orchestrator ?? 'none';
}

export default {
  samples: [
    { name: 'orchestrator home', schema: OrchestratorHomeSchema, value: emptyHome },
    { name: 'active orchestrator home', schema: OrchestratorHomeSchema, value: activeHome },
    { name: 'started orchestrator home', schema: OrchestratorHomeSchema, value: startedHome },
  ],
  sessionStreams: () =>
    Object.fromEntries(
      orchestratorSessions.map(({ detail, events }) => [
        detail.id,
        { status: detail, events: [...events] },
      ]),
    ),
  routes: [
    {
      method: 'GET',
      path: HOME_PATH,
      respond: (_request, options, match) => {
        switch (scenarioOf(options, match)) {
          case null:
            return error(404, 'Not Found', 'Project not found');
          case 'unavailable':
            return error(404, 'Not Found', 'Cannot GET /api/projects/:id/orchestrator');
          case 'failing':
            return error(500, 'Internal Server Error', 'The database is not reachable');
          case 'active':
            return json(200, activeHome);
          case 'started':
            return json(200, startedHome);
          case 'none':
            return json(200, emptyHome);
        }
      },
    },
    {
      method: 'POST',
      path: HOME_PATH,
      respond: (_request, options, match) => {
        switch (scenarioOf(options, match)) {
          case null:
            return error(404, 'Not Found', 'Project not found');
          case 'unavailable':
            return error(404, 'Not Found', 'Cannot POST /api/projects/:id/orchestrator');
          case 'failing':
            return error(503, 'Service Unavailable', 'No sandbox can start right now');
          case 'active':
            return json(200, activeHome);
          case 'started':
            return json(200, startedHome);
          case 'none':
            return json(201, startedHome);
        }
      },
      // The session exists from now on: the next GET returns it.
      update: (response) => (response.status === 201 ? { orchestrator: 'started' } : {}),
    },
  ],
} satisfies FixtureContribution;
