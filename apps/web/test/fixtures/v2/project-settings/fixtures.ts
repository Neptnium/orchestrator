import {
  AgentSettingsApiErrorSchema,
  CreateCueRequestSchema,
  CueApiErrorSchema,
  CueListSchema,
  CueRunAcceptedSchema,
  CueSchema,
  EnvironmentApiErrorSchema,
  EnvironmentVariableListSchema,
  EnvVarNameSchema,
  ImportEnvironmentRequestSchema,
  ProjectSchema,
  PolicySettingsSchema,
  ProjectSettingsSchema,
  PutEnvironmentVariableRequestSchema,
  UpdateCueRequestSchema,
  type Cue,
  type EnvironmentVariable,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts.ts';
import { error, json, noContent } from '../responses.ts';
import { FIXTURE_NOW, fixtureId } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import {
  agentRefusal,
  cueLimit,
  cueScriptRunning,
  defaultsProject,
  environmentLimit,
  fullCues,
  fullVariables,
  longCues,
  sampleCues,
  sampleVariables,
  settingsChatNotifications,
  settingsIssueTracker,
  settingsOrganizationPolicy,
  settingsProject,
  settingsProjectInOrganization,
  settingsRepositories,
  settingsWebhooks,
  twelveVariables,
} from './data.ts';

/** Environment lists of the scenarios: the mockup's, twelve, the limit, none, or no route. */
export type EnvironmentScenario = 'sample' | 'twelve' | 'full' | 'empty' | 'missing';

/** Cue lists of the scenarios: the mockup's, long ones, the limit, none, or no route. */
export type CuesScenario = 'sample' | 'long' | 'full' | 'empty' | 'missing';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** cctf-2's variables and cues in the settings modal; the mockups' by default. */
    projectSettings?: {
      /** Which variable list `GET /api/projects/:id/environment` answers. */
      environment?: EnvironmentScenario;
      /** Which cue list `GET /api/projects/:id/cues` answers. */
      cues?: CuesScenario;
    };
  }
}

/** Variables of each scenario (`missing` answers 404). */
const VARIABLES: Readonly<Record<Exclude<EnvironmentScenario, 'missing'>, EnvironmentVariable[]>> =
  {
    sample: sampleVariables,
    twelve: twelveVariables,
    full: fullVariables,
    empty: [],
  };

/** Cues of each scenario (`missing` answers 404). */
const CUES: Readonly<Record<Exclude<CuesScenario, 'missing'>, Cue[]>> = {
  sample: sampleCues,
  long: longCues,
  full: fullCues,
  empty: [],
};

/**
 * The variables a scenario starts with.
 *
 * @param options - Mock state.
 * @returns The list, or null when the route is missing.
 */
function scenarioVariables(options: Readonly<MockApiOptions>): EnvironmentVariable[] | null {
  const scenario = options.projectSettings?.environment ?? 'sample';
  return scenario === 'missing' ? null : VARIABLES[scenario];
}

/**
 * The cues a scenario starts with.
 *
 * @param options - Mock state.
 * @returns The list, or null when the route is missing.
 */
function scenarioCues(options: Readonly<MockApiOptions>): Cue[] | null {
  const scenario = options.projectSettings?.cues ?? 'sample';
  return scenario === 'missing' ? null : CUES[scenario];
}

/** Path of cctf-2's environment routes. */
const environmentPath = `/api/projects/${project.id}/environment`;

/** Path of cctf-2's cue routes. */
const cuesPath = `/api/projects/${project.id}/cues`;

/** UUID pattern of the path captures. */
const UUID = '[0-9a-f-]{36}';

/*
 * The settings routes for cctf-2 (docs/protocol.md "Environment", "Cues").
 * Like the other mock routes they store nothing: an answer is built from the
 * request, and a list comes back as the scenario starts. A value sent to the
 * environment routes is checked and dropped, never echoed.
 */
export default {
  samples: [
    { name: 'cctf-2 settings', schema: ProjectSettingsSchema, value: settingsProject.settings },
    {
      name: 'cctf-2 in an organization',
      schema: ProjectSchema,
      value: settingsProjectInOrganization,
    },
    {
      name: "cctf-2's organization policy",
      schema: PolicySettingsSchema,
      value: settingsOrganizationPolicy,
    },
    { name: 'project with default settings', schema: ProjectSchema, value: defaultsProject },
    {
      name: 'environment variables',
      schema: EnvironmentVariableListSchema,
      value: sampleVariables,
    },
    {
      name: 'twelve environment variables',
      schema: EnvironmentVariableListSchema,
      value: twelveVariables,
    },
    {
      name: 'environment at its limit',
      schema: EnvironmentVariableListSchema,
      value: fullVariables,
    },
    { name: 'cues', schema: CueListSchema, value: sampleCues },
    { name: 'long cues', schema: CueListSchema, value: longCues },
    { name: 'cues at their limit', schema: CueListSchema, value: fullCues },
    { name: 'agent settings refusal', schema: AgentSettingsApiErrorSchema, value: agentRefusal },
    {
      name: 'environment limit refusal',
      schema: EnvironmentApiErrorSchema,
      value: environmentLimit,
    },
    { name: 'cue limit refusal', schema: CueApiErrorSchema, value: cueLimit },
    { name: 'cue script running refusal', schema: CueApiErrorSchema, value: cueScriptRunning },
  ],
  routes: [
    // The parts of the merged tabs (ST9) in their empty states.
    {
      method: 'GET',
      path: `/api/projects/${project.id}/repositories`,
      respond: () => json(200, settingsRepositories),
    },
    {
      method: 'GET',
      path: `/api/projects/${project.id}/issue-tracker`,
      respond: () => json(200, settingsIssueTracker),
    },
    {
      method: 'GET',
      path: `/api/projects/${project.id}/notifications/chat`,
      respond: () => json(200, settingsChatNotifications),
    },
    {
      method: 'GET',
      path: `/api/projects/${project.id}/webhooks`,
      respond: () => json(200, settingsWebhooks),
    },
    {
      method: 'GET',
      path: environmentPath,
      respond: (_request, options) => {
        const list = scenarioVariables(options);
        return list === null ? error(404, 'Not Found', 'Cannot GET environment') : json(200, list);
      },
    },
    {
      method: 'PUT',
      path: new RegExp(`^${environmentPath}/([^/]+)$`),
      respond: ({ body }, options, [, encoded = '']) => {
        const name = decodeURIComponent(encoded);
        const list = scenarioVariables(options) ?? [];
        const parsed = PutEnvironmentVariableRequestSchema.safeParse(body);
        if (!EnvVarNameSchema.safeParse(name).success || !parsed.success) {
          return error(400, 'Bad Request', 'Invalid variable name or value');
        }
        const exists = list.some((entry) => entry.name === name);
        if (!exists && list.length >= fullVariables.length) return json(409, environmentLimit);
        return json(exists ? 200 : 201, {
          name,
          set: parsed.data.value !== '',
          updatedAt: FIXTURE_NOW,
        });
      },
    },
    {
      method: 'POST',
      path: `${environmentPath}/import`,
      respond: ({ body }, options) => {
        const parsed = ImportEnvironmentRequestSchema.safeParse(body);
        if (!parsed.success) return error(400, 'Bad Request', 'Invalid import');
        const byName = new Map(
          (scenarioVariables(options) ?? []).map((entry) => [entry.name, entry]),
        );
        for (const entry of parsed.data.variables) {
          byName.set(entry.name, {
            name: entry.name,
            set: entry.value !== '',
            updatedAt: FIXTURE_NOW,
          });
        }
        if (byName.size > fullVariables.length) return json(409, environmentLimit);
        return json(
          200,
          [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
        );
      },
    },
    {
      method: 'DELETE',
      path: new RegExp(`^${environmentPath}/([^/]+)$`),
      respond: () => noContent(),
    },
    {
      method: 'GET',
      path: cuesPath,
      respond: (_request, options) => {
        const list = scenarioCues(options);
        return list === null ? error(404, 'Not Found', 'Cannot GET cues') : json(200, list);
      },
    },
    {
      method: 'POST',
      path: cuesPath,
      respond: ({ body }, options) => {
        const parsed = CreateCueRequestSchema.safeParse(body);
        if (!parsed.success) return error(400, 'Bad Request', 'Invalid cue');
        if ((scenarioCues(options) ?? []).length >= fullCues.length) return json(409, cueLimit);
        return json(
          201,
          CueSchema.parse({
            id: fixtureId(12, 999),
            projectId: project.id,
            ...parsed.data,
            createdAt: FIXTURE_NOW,
            updatedAt: FIXTURE_NOW,
          }),
        );
      },
    },
    {
      method: 'PATCH',
      path: new RegExp(`^/api/cues/(${UUID})$`),
      respond: ({ body }, options, [, id]) => {
        const found = [...longCues, ...fullCues, ...(scenarioCues(options) ?? [])].find(
          (entry) => entry.id === id,
        );
        const parsed = UpdateCueRequestSchema.safeParse(body);
        if (found === undefined) return error(404, 'Not Found', 'No such cue');
        if (!parsed.success) return error(422, 'Unprocessable Entity', 'Invalid cue');
        return json(200, CueSchema.parse({ ...found, ...parsed.data, updatedAt: FIXTURE_NOW }));
      },
    },
    {
      method: 'DELETE',
      path: new RegExp(`^/api/cues/(${UUID})$`),
      respond: () => noContent(),
    },
    {
      method: 'POST',
      path: new RegExp(`^/api/sessions/(${UUID})/cues/(${UUID})/run$`),
      respond: (_request, options, [, , cueId]) => {
        const found = [...longCues, ...(scenarioCues(options) ?? [])].find(
          (entry) => entry.id === cueId,
        );
        if (found === undefined) return error(404, 'Not Found', 'No such cue');
        return json(
          202,
          CueRunAcceptedSchema.parse({ commandId: fixtureId(4, 900), kind: found.kind }),
        );
      },
    },
  ],
} satisfies FixtureContribution;
