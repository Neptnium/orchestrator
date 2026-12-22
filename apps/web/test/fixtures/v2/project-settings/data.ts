import {
  AgentSettingsApiErrorSchema,
  ChatNotificationSettingsSchema,
  GIB,
  IssueTrackerSettingsSchema,
  PolicySettingsSchema,
  ProjectRepositoryListSchema,
  ProjectWebhookListSchema,
  CueApiErrorSchema,
  CueListSchema,
  EnvironmentApiErrorSchema,
  EnvironmentVariableListSchema,
  MAX_CUES_PER_PROJECT,
  MAX_ENV_VARIABLES,
  ProjectSchema,
  type AgentSettingsApiError,
  type Cue,
  type CueApiError,
  type EnvironmentApiError,
  type ChatNotificationSettings,
  type EnvironmentVariable,
  type IssueTrackerSettings,
  type PolicySettings,
  type ProjectRepository,
  type Project,
} from '@app/protocol';
import { fixtureId, fixtureTime } from '../shared/ids.ts';
import { project, projectRecord } from '../shared/project.ts';
import { fixtureSessionPath } from '../shared/sessions.ts';
import type {
  LegacySettingsTab,
  SettingsTab,
} from '../../../../src/features/project-settings/settings-url';
import { team } from '../organizations/data.ts';

/*
 * Sample content of the project settings modal (SPEC.md's cctf-2 project):
 * its environment variables and cues as the mockups show them, longer and
 * full lists for the limits, and the error bodies the server answers.
 * Values are built through the protocol schemas.
 */

/** The settings tabs a URL can open, old ids included (they open the tab that holds them). */
export type SettingsTabFixture = SettingsTab | LegacySettingsTab;

/**
 * URL of a page with cctf-2's settings open, as the mockups draw them (over
 * the speed-trap session).
 *
 * @param tab - Tab to open; none opens General (the navigation on phones).
 * @param page - Path of the page behind; the speed-trap session by default.
 * @returns The URL.
 */
export function settingsUrl(
  tab?: SettingsTabFixture,
  page = fixtureSessionPath('speed-trap'),
): string {
  const tabParam = tab === undefined ? '' : `&settingsTab=${tab}`;
  return `${page}?settings=${project.id}${tabParam}`;
}

/** cctf-2 with the Agents and Scripts shown in the settings mockups. */
export const settingsProject: Project = ProjectSchema.parse({
  ...projectRecord(),
  defaultBranchAuto: true,
  settings: {
    agents: {
      worker: {
        driver: 'claude-code',
        model: 'opus-5.5-1m',
        effort: 'high',
        approvalMode: 'auto',
      },
      orchestrator: {
        driver: 'claude-code',
        model: 'opus-5.5-1m',
        effort: 'high',
        approvalMode: 'auto',
      },
      reviewer: { driver: 'codex', model: 'gpt-6.2-sol', effort: null, approvalMode: 'auto' },
    },
    scripts: {
      setup: [
        { command: 'pnpm install --frozen-lockfile', timeLimitMinutes: 30 },
        { command: 'python3 tools/gzctf.py check', timeLimitMinutes: 10 },
      ],
      cleanup: [{ command: 'docker compose down', timeLimitMinutes: 2 }],
    },
  },
});

/** cctf-2 as a project that never saved settings. */
export const defaultsProject: Project = projectRecord();

/**
 * An environment variable as the list returns it.
 *
 * @param name - Its name.
 * @param minutesAgo - How long before the fixtures' "now" it was saved.
 * @param set - Whether a value is stored.
 * @returns The variable.
 */
function variable(name: string, minutesAgo: number, set = true): EnvironmentVariable {
  return { name, set, updatedAt: fixtureTime(120 - minutesAgo) };
}

/** The variables of the Environment mockup. */
export const sampleVariables: EnvironmentVariable[] = EnvironmentVariableListSchema.parse([
  variable('GZCTF_TOKEN', 18 * 60),
  variable('GZCTF_URL', 26 * 60),
]);

/** A name long enough to need an ellipsis in the 180px name column. */
export const LONG_VARIABLE_NAME = 'GZCTF_CHALLENGE_UPLOAD_SERVICE_ACCOUNT_PRIVATE_KEY_PEM';

/** Twelve variables, one without a value and one with a long name, by name. */
export const twelveVariables: EnvironmentVariable[] = EnvironmentVariableListSchema.parse(
  [
    variable('DATABASE_URL', 3 * 60),
    variable('GZCTF_ADMIN_PASSWORD', 26 * 60),
    variable(LONG_VARIABLE_NAME, 2 * 24 * 60),
    variable('GZCTF_TOKEN', 18 * 60),
    variable('GZCTF_URL', 26 * 60),
    variable('MINIO_ACCESS_KEY', 5 * 24 * 60),
    variable('MINIO_SECRET_KEY', 5 * 24 * 60),
    variable('OPTIONAL_FLAG', 40, false),
    variable('PLAYWRIGHT_BROWSERS_PATH', 9 * 24 * 60),
    variable('REDIS_URL', 3 * 60),
    variable('SENTRY_DSN', 12 * 24 * 60),
    variable('SMTP_PASSWORD', 7),
  ].sort((a, b) => a.name.localeCompare(b.name)),
);

/** A project at the variable limit. */
export const fullVariables: EnvironmentVariable[] = EnvironmentVariableListSchema.parse(
  Array.from({ length: MAX_ENV_VARIABLES }, (_, index) =>
    variable(`VARIABLE_${String(index + 1).padStart(3, '0')}`, index),
  ),
);

/** A `.env` paste with a comment, `export`, quotes, a line without `=` and a reserved name. */
export const PASTED_ENV = [
  '# cctf-2 local services',
  'GZCTF_URL=http://localhost:8080',
  'export GZCTF_TOKEN="sk-paste-0123456789"',
  'this line has no equals sign',
  "ORCH_RUNNER_TOKEN='never-allowed'",
  'SHORT=abc',
].join('\n');

/**
 * A cue as the API returns it.
 *
 * @param n - Index (its id and creation order).
 * @param fields - Name, kind, body and description.
 * @returns The cue.
 */
function cue(
  n: number,
  fields: Pick<Cue, 'name' | 'kind' | 'body'> & Partial<Pick<Cue, 'description'>>,
): Cue {
  return {
    id: fixtureId(12, n),
    projectId: project.id,
    description: null,
    createdAt: fixtureTime(-60 + n),
    updatedAt: fixtureTime(-60 + n),
    ...fields,
  };
}

/** The cues of the Cues mockup. */
export const sampleCues: Cue[] = CueListSchema.parse([
  cue(1, { name: 'Run checks', kind: 'command', body: 'python3 tools/gzctf.py check' }),
  cue(2, {
    name: 'Review my changes',
    kind: 'prompt',
    body: "Relis le diff de ta branche, signale les bugs et tout flag qui fuiterait avant d'ouvrir la PR.",
  }),
]);

/** Cues with long names, bodies and a description, for the ellipsis. */
export const longCues: Cue[] = CueListSchema.parse([
  ...sampleCues,
  cue(3, {
    name: 'Rebuild every challenge container from scratch and rerun the full validation suite',
    kind: 'command',
    body: 'docker compose -f deploy/compose.yaml -f deploy/compose.ci.yaml build --no-cache --pull && python3 tools/gzctf.py check --all --strict --timeout 600 --report reports/validation.json',
    description: 'Slow: about twelve minutes on the shared runner.',
  }),
]);

/** A project at the cue limit. */
export const fullCues: Cue[] = CueListSchema.parse(
  Array.from({ length: MAX_CUES_PER_PROJECT }, (_, index) =>
    cue(100 + index, {
      name: `Cue ${String(index + 1)}`,
      kind: index % 2 === 0 ? 'command' : 'prompt',
      body:
        index % 2 === 0
          ? `make challenge-${String(index + 1)}`
          : `Check challenge ${String(index + 1)}.`,
    }),
  ),
);

/** A command long enough to show the counter (over 90% of the 4,000 characters). */
export const LONG_COMMAND = `python3 tools/gzctf.py check ${Array.from({ length: 140 }, (_, index) => `--challenge=challenge-${String(index + 1).padStart(3, '0')}`).join(' ')}`;

/** 422 answer when the reviewer's model is not among those the driver reported. */
export const agentRefusal: AgentSettingsApiError = AgentSettingsApiErrorSchema.parse({
  statusCode: 422,
  error: 'Unprocessable Entity',
  message: 'The agent settings are refused by the driver catalog',
  code: 'invalid_agent',
  problems: [{ role: 'reviewer', field: 'model', code: 'unknown_model' }],
});

/** 409 answer of an environment change past the limits (the message names no value). */
export const environmentLimit: EnvironmentApiError = EnvironmentApiErrorSchema.parse({
  statusCode: 409,
  error: 'Conflict',
  message: 'A project holds at most 100 variables',
  code: 'limit_reached',
});

/** 409 answer of a value sent to a server without an encryption key. */
export const environmentKeyMissing: EnvironmentApiError = EnvironmentApiErrorSchema.parse({
  statusCode: 409,
  error: 'Conflict',
  message: 'Environment values cannot be stored: the server has no ORCH_ENVIRONMENT_KEY',
  code: 'encryption_key_missing',
});

/** 409 answer of a new cue past the limit. */
export const cueLimit: CueApiError = CueApiErrorSchema.parse({
  statusCode: 409,
  error: 'Conflict',
  message: 'A project holds at most 50 cues',
  code: 'limit_reached',
});

/** 409 answer of a command cue while another one runs. */
export const cueScriptRunning: CueApiError = CueApiErrorSchema.parse({
  statusCode: 409,
  error: 'Conflict',
  message: 'Another command cue is running',
  code: 'script_running',
});

/**
 * The policy of cctf-2's organization (ST9): it sets the starting size and
 * the process cap; the other tiers come from the instance and the disk cap
 * from the instance defaults.
 */
export const settingsOrganizationPolicy: PolicySettings = PolicySettingsSchema.parse({
  policy: {
    sandboxResources: { default: { cpus: 2, memoryBytes: 4 * GIB }, pidsLimit: 4096 },
  },
  instanceDefaults: { sandboxResources: { diskBytes: 20 * GIB } },
  sandboxResourceBounds: {
    ceiling: { cpus: 16, memoryBytes: 32 * GIB },
    inherited: {
      default: { cpus: 4, memoryBytes: 8 * GIB },
      autoApproveMax: { cpus: 4, memoryBytes: 8 * GIB },
      approvalMax: { cpus: 8, memoryBytes: 16 * GIB },
    },
  },
  affectedProjects: [],
});

/**
 * cctf-2 in an organization, with two inherited values overridden: sandboxes
 * start with 1 vCPU, and stop after 30 idle minutes.
 */
export const settingsProjectInOrganization: Project = ProjectSchema.parse({
  ...settingsProject,
  organizationId: team.id,
  settings: {
    ...settingsProject.settings,
    sandboxIdleStopMinutes: 30,
    sandboxResources: { default: { cpus: 1 } },
  },
});

/** cctf-2's repositories (Repositories tab): its one primary repository. */
export const settingsRepositories: ProjectRepository[] = ProjectRepositoryListSchema.parse([
  {
    id: fixtureId(21, 1),
    connectionId: null,
    repoUrl: settingsProject.repoUrl,
    fullName: 'you/cctf-2',
    defaultBranch: settingsProject.defaultBranch,
    defaultBranchAuto: true,
    folderName: 'cctf-2',
    primary: true,
  },
]);

/** No issue tracker linked yet (Integrations tab). */
export const settingsIssueTracker: IssueTrackerSettings = IssueTrackerSettingsSchema.parse({
  encryptionAvailable: true,
  tracker: null,
});

/** Chat notifications not set up for the project (Integrations tab). */
export const settingsChatNotifications: ChatNotificationSettings =
  ChatNotificationSettingsSchema.parse({
    available: true,
    interactionUrl: null,
    slack: 'unconfigured',
    teams: 'unconfigured',
  });

/** No outgoing webhook yet (Integrations tab). */
export const settingsWebhooks: ReturnType<typeof ProjectWebhookListSchema.parse> =
  ProjectWebhookListSchema.parse({
    webhooks: [],
    encryptionAvailable: true,
  });
