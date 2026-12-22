import {
  EnsureOrchestratorRequestSchema,
  OrchestratorHomeSchema,
  chosenAgentFields,
  offeredRoleAgent,
  resolveSessionAgent,
  type AgentDriverId,
  type AgentEffort,
  type ApprovalMode,
  type OrchestratorHome,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { project, projectRecord } from '../shared/project.ts';
import { activeHome, emptyHome, orchestratorSessions, startedHome } from './data.ts';

/**
 * What `GET /api/projects/:id/orchestrator` answers for cctf-2: `none`, the
 * home (no session yet, the default); `active`, the working orchestrator's
 * chat; `started`, the session the home just created; `unavailable`, a 404
 * (a server without the orchestrator); `failing`, a 500.
 */
export type OrchestratorScenario =
  'none' | 'dormant' | 'active' | 'started' | 'unavailable' | 'failing';

/** The agent settings of an orchestrator session. */
export interface OrchestratorSettings {
  driver: AgentDriverId;
  model: string | null;
  effort: AgentEffort | null;
  approvalMode: ApprovalMode;
}

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** State of the cctf-2 orchestrator; `none` (the home) by default. */
    orchestrator?: OrchestratorScenario;
    /** Settings the home's `POST` created the session with (`started`), as the server keeps them. */
    orchestratorSettings?: OrchestratorSettings;
  }
}

/**
 * The home with its session's settings replaced, as the server returns a
 * session created with them.
 *
 * @param home - A home with a session.
 * @param settings - The settings, or undefined to keep the fixture's.
 * @returns The home.
 */
function withSettings(home: OrchestratorHome, settings: OrchestratorSettings | undefined) {
  if (settings === undefined || home.session === null) return home;
  return OrchestratorHomeSchema.parse({ ...home, session: { ...home.session, ...settings } });
}

/**
 * The settings of a session, from a home's JSON body.
 *
 * @param body - The response body.
 * @returns Its session's settings, or undefined.
 */
function settingsOf(body: string): OrchestratorSettings | undefined {
  const { session } = OrchestratorHomeSchema.parse(JSON.parse(body));
  if (session === null) return undefined;
  const { driver, model, effort, approvalMode } = session;
  return { driver, model, effort, approvalMode };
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

const dormantHome = OrchestratorHomeSchema.parse({
  ...startedHome,
  session: {
    ...startedHome.session,
    status: 'stopped',
    activity: 'stopped',
    sandboxId: null,
    lastSeq: 0,
  },
});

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
          case 'dormant':
            return json(200, dormantHome);
          case 'started':
            return json(200, withSettings(startedHome, options.orchestratorSettings));
          case 'none':
            return json(200, emptyHome);
        }
      },
    },
    {
      method: 'POST',
      path: /^\/api\/projects\/([^/]+)\/orchestrator\/open$/,
      respond: (_request, options, match) =>
        scenarioOf(options, match) === null
          ? error(404, 'Not Found', 'Project not found')
          : json(200, dormantHome),
      update: (response) => (response.status === 200 ? { orchestrator: 'dormant' } : {}),
    },
    {
      method: 'POST',
      path: HOME_PATH,
      respond: ({ body }, options, match) => {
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
            // An existing session is returned as it is, whatever the request asks.
            return json(200, withSettings(startedHome, options.orchestratorSettings));
          case 'none':
          case 'dormant': {
            // Created as the server does: the fields asked for, the project's orchestrator agent
            // for the others (`chosenAgentFields`, `resolveSessionAgent`).
            const asked = EnsureOrchestratorRequestSchema.safeParse(body ?? {});
            if (!asked.success) return error(400, 'Bad Request', 'Invalid orchestrator settings');
            const { settings } = options.sampleProject ?? projectRecord();
            const agent = resolveSessionAgent(
              chosenAgentFields(body, asked.data),
              offeredRoleAgent(settings, 'orchestrator'),
            );
            return json(201, withSettings(startedHome, agent));
          }
        }
      },
      // The session exists from now on, with its settings: the next reads return it.
      update: (response) =>
        response.status === 201
          ? { orchestrator: 'started', orchestratorSettings: settingsOf(response.body) }
          : {},
    },
  ],
} satisfies FixtureContribution;
