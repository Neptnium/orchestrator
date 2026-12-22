import { IdSchema } from './common.js';
import { z } from 'zod';
import { ProjectMcpServersSchema } from './project-mcp.js';
import { SandboxComputeTierSchema } from './organization-policies.js';
import {
  DEFAULT_PROJECT_MERGE_SETTINGS,
  ProjectMergeSettingsPatchSchema,
  ProjectMergeSettingsSchema,
} from './merge-requests.js';
import { SandboxIdleMinutesSchema } from './sandbox-idle.js';
import { ProjectSandboxImageSchema } from './sandbox-image.js';
import {
  AgentEffortSchema,
  type AgentModel,
  type ApprovalMode,
  ApprovalModeSchema,
  approvalModeRank,
  clampApprovalMode,
  LEGACY_APPROVAL_MODE,
  ModelIdSchema,
  NEW_SESSION_APPROVAL_MODE,
} from './agent.js';
import type { DriverInfo } from './api.js';
import {
  applyAutomationPatch,
  DEFAULT_WORKER_AUTOMATION,
  SessionAutomationPatchSchema,
  SessionAutomationSchema,
} from './automation.js';
import { AgentDriverIdSchema, hasDefinedField } from './common.js';
import {
  DEFAULT_PROJECT_EGRESS,
  EgressRuleTextSchema,
  MAX_PROJECT_EGRESS_HOSTS,
  ProjectEgressSchema,
} from './egress.js';
import {
  CleanupStepListSchema,
  NO_PROJECT_SCRIPTS,
  ProjectScriptsSchema,
  SetupStepListSchema,
} from './scripts.js';
import { type SessionRole, SessionRoleSchema } from './session-meta.js';

/*
 * A project's settings (the project settings modal): the agent of each
 * role, the automation toggles new workers start with, and the Setup and
 * Cleanup scripts. Environment variables and cues are their own resources
 * (`environment.ts`, `cues.ts`): a value must never reach the browser, and
 * a cue has an id of its own. See docs/protocol.md, "Project settings".
 */

/**
 * Schema of the agent a role runs with: driver, model, effort and approval
 * mode, as the Agents tab shows them per role.
 *
 * @remarks
 * `model` and `effort` are null for the driver's defaults ("Default").
 */
export const RoleAgentSchema = z.object({
  driver: AgentDriverIdSchema,
  /** Model; null: the driver's default. */
  model: ModelIdSchema.nullable(),
  /** Effort; null: the default. */
  effort: AgentEffortSchema.nullable(),
  approvalMode: ApprovalModeSchema,
});

/** The agent a role runs with. */
export type RoleAgent = z.infer<typeof RoleAgentSchema>;

/**
 * Legacy agent settings for an unset role and standalone sessions. A server
 * that disables Fake resolves unset project roles against the caller's catalog.
 */
export const FALLBACK_ROLE_AGENT: Readonly<RoleAgent> = {
  driver: 'fake',
  model: null,
  effort: null,
  approvalMode: LEGACY_APPROVAL_MODE,
};

/** Guidance when an unset role has no usable agent. */
export const NO_AVAILABLE_ROLE_AGENT =
  'No agent is available for this role. Connect an agent account or choose the role’s agent in Project settings.';

/**
 * Schema of the agents of a project, one per role.
 *
 * @remarks
 * `worker`: new worker sessions (the "New task" dialog, an orchestrator's
 * `create_worker`, an automation run). `orchestrator`: the project's
 * orchestrator session. `reviewer`: the reviewer of a built-in review run
 * (`SessionReviews.reviewer`). A role the project never set has
 * {@link FALLBACK_ROLE_AGENT}.
 */
export const ProjectAgentsSchema = z.object({
  worker: RoleAgentSchema.default(FALLBACK_ROLE_AGENT),
  orchestrator: RoleAgentSchema.default(FALLBACK_ROLE_AGENT),
  reviewer: RoleAgentSchema.default(FALLBACK_ROLE_AGENT),
});

/** The agents of a project, one per role. */
export type ProjectAgents = z.infer<typeof ProjectAgentsSchema>;

/** Labels of the Agents tab's sections, per role. */
export const ROLE_AGENT_LABELS: Readonly<Record<SessionRole, string>> = {
  worker: 'Worker',
  orchestrator: 'Orchestrator agent',
  reviewer: 'Reviewer',
};

/** Agents of a project that never chose any. */
export const DEFAULT_PROJECT_AGENTS: Readonly<ProjectAgents> = {
  worker: FALLBACK_ROLE_AGENT,
  orchestrator: FALLBACK_ROLE_AGENT,
  reviewer: FALLBACK_ROLE_AGENT,
};

/**
 * A project's sandbox size: only the starting CPU and memory of a new
 * sandbox (`default`), each absent field inherited from the workspace's
 * starting size (Settings › Sandboxes › Size). A value may be lower or
 * higher than the workspace's, up to the workspace's automatic approval
 * maximum: the server refuses a higher value when it is written, and
 * clamps a stored one at read when the workspace later lowers that maximum.
 * The agent's requests in a session and their approval use the workspace
 * tiers only.
 */
export const ProjectSandboxSizeSchema = z.strictObject({
  default: SandboxComputeTierSchema.optional(),
});

/** A project's starting sandbox size, see {@link ProjectSandboxSizeSchema}. */
export type ProjectSandboxSize = z.infer<typeof ProjectSandboxSizeSchema>;

/**
 * Per-project sandbox resource fields an earlier version stored and this one
 * ignores: the project's own automatic and approval maximums, disk and
 * process caps. The workspace tiers and limits apply instead. A server of
 * the previous version may still write them during a rolling upgrade; they
 * are dropped when a stored project is read, and the next save leaves them
 * out.
 */
export const RETIRED_PROJECT_SANDBOX_FIELDS = [
  'autoApproveMax',
  'approvalMax',
  'diskBytes',
  'pidsLimit',
] as const;

/**
 * Reads a project's stored sandbox size, by this version or an earlier one:
 * like {@link ProjectSandboxSizeSchema}, after dropping the
 * {@link RETIRED_PROJECT_SANDBOX_FIELDS}. Requests use the strict schema,
 * which refuses them.
 */
export const StoredProjectSandboxSizeSchema = z.preprocess((value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const retired = new Set<string>(RETIRED_PROJECT_SANDBOX_FIELDS);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([field]) => !retired.has(field)),
  );
}, ProjectSandboxSizeSchema);

/**
 * Schema of a project's settings, the `settings` of `Project`.
 *
 * @remarks
 * Stored as JSON with the project. Every field has a default, so a project
 * stored as `{}` (every project created before these fields) parses:
 * - `agents`: the agent of each role ({@link ProjectAgentsSchema});
 * - `workerAutomation`: the toggles a new worker session starts with
 *   (`SessionAutomation`); "Auto review PRs" on the General tab is its
 *   `autoReview`. A session changes its own afterwards;
 * - `scripts`: the Setup and Cleanup steps (`ProjectScriptsSchema`);
 * - `egress`: the hosts the project adds to the installation's egress
 *   allowlist in `restricted` mode (`ProjectEgressSchema`);
 * - `merges`: the merge button's default method and what the agent's merge
 *   command does (`ProjectMergeSettingsSchema`);
 * - `sandboxResources`: the starting size of the project's sandboxes
 *   ({@link ProjectSandboxSizeSchema}), absent to inherit the workspace's.
 *
 * Nothing here is secret: settings go to the browser with the project.
 */
export const ProjectSettingsSchema = z.object({
  agents: ProjectAgentsSchema.prefault({}),
  workerAutomation: SessionAutomationSchema.default(DEFAULT_WORKER_AUTOMATION),
  scripts: ProjectScriptsSchema.prefault({}),
  egress: ProjectEgressSchema.prefault({}),
  sandboxImage: ProjectSandboxImageSchema.nullable().default(null),
  sandboxIdleStopMinutes: SandboxIdleMinutesSchema.nullable().default(null),
  shareOrchestratorSandbox: z.boolean().default(false),
  mcpServers: ProjectMcpServersSchema.default([]),
  sandboxResources: StoredProjectSandboxSizeSchema.optional(),
  merges: ProjectMergeSettingsSchema.prefault({}),
});

/** A project's settings, see {@link ProjectSettingsSchema}. */
export type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

/**
 * A project's settings as stored: any part may be absent (a project created
 * before it existed stores `{}`). Parse with {@link ProjectSettingsSchema}
 * to get every default.
 */
export type ProjectSettingsInput = z.input<typeof ProjectSettingsSchema>;

/** Settings of a project that never saved any (`ProjectSettingsSchema.parse({})`). */
export const DEFAULT_PROJECT_SETTINGS: Readonly<ProjectSettings> = {
  agents: DEFAULT_PROJECT_AGENTS,
  workerAutomation: DEFAULT_WORKER_AUTOMATION,
  scripts: NO_PROJECT_SCRIPTS,
  egress: DEFAULT_PROJECT_EGRESS,
  sandboxImage: null,
  sandboxIdleStopMinutes: null,
  shareOrchestratorSandbox: false,
  mcpServers: [],
  merges: DEFAULT_PROJECT_MERGE_SETTINGS,
};

/**
 * Schema of the `settings` of `PATCH /api/projects/:id`: what to change, at
 * least one thing.
 *
 * @remarks
 * A role in `agents` is replaced whole (the Agents tab sends the role's
 * four choices). `workerAutomation` changes the toggles it names. A phase
 * in `scripts` replaces that phase's whole list. `egress.allowedHosts`
 * replaces the whole list. Absent parts keep their value
 * ({@link applyProjectSettingsPatch}).
 */
export const ProjectSettingsPatchSchema = z
  .object({
    agents: z
      .object({
        worker: RoleAgentSchema.optional(),
        orchestrator: RoleAgentSchema.optional(),
        reviewer: RoleAgentSchema.optional(),
      })
      .refine(hasDefinedField, 'Nothing to change')
      .optional(),
    workerAutomation: SessionAutomationPatchSchema.optional(),
    sandboxImage: ProjectSandboxImageSchema.nullable().optional(),
    sandboxIdleStopMinutes: SandboxIdleMinutesSchema.nullable().optional(),
    shareOrchestratorSandbox: z.boolean().optional(),
    mcpServers: ProjectMcpServersSchema.optional(),
    sandboxResources: ProjectSandboxSizeSchema.nullable().optional(),
    merges: ProjectMergeSettingsPatchSchema.optional(),
    scripts: z
      .object({
        setup: SetupStepListSchema.optional(),
        cleanup: CleanupStepListSchema.optional(),
      })
      .refine(hasDefinedField, 'Nothing to change')
      .optional(),
    egress: z
      .object({ allowedHosts: z.array(EgressRuleTextSchema).max(MAX_PROJECT_EGRESS_HOSTS) })
      .optional(),
  })
  .refine(hasDefinedField, 'Nothing to change');

/** What to change in a project's settings, see {@link ProjectSettingsPatchSchema}. */
export type ProjectSettingsPatch = z.infer<typeof ProjectSettingsPatchSchema>;

function sandboxResourcePatch(
  current: ProjectSettings['sandboxResources'],
  patch: ProjectSettingsPatch['sandboxResources'],
): Pick<ProjectSettings, 'sandboxResources'> {
  const limits = patch === undefined ? current : patch;
  return limits == null ? {} : { sandboxResources: limits };
}

/**
 * Applies a patch to a project's settings.
 *
 * @param current - Settings before the change.
 * @param patch - What to change; absent parts keep their value.
 * @returns The settings after the change.
 */
export function applyProjectSettingsPatch(
  current: ProjectSettings,
  patch: ProjectSettingsPatch,
): ProjectSettings {
  return {
    agents: {
      worker: patch.agents?.worker ?? current.agents.worker,
      orchestrator: patch.agents?.orchestrator ?? current.agents.orchestrator,
      reviewer: patch.agents?.reviewer ?? current.agents.reviewer,
    },
    workerAutomation:
      patch.workerAutomation === undefined
        ? current.workerAutomation
        : applyAutomationPatch(current.workerAutomation, patch.workerAutomation),
    scripts: {
      setup: patch.scripts?.setup ?? current.scripts.setup,
      cleanup: patch.scripts?.cleanup ?? current.scripts.cleanup,
    },
    egress: patch.egress ?? current.egress,
    mcpServers: patch.mcpServers ?? current.mcpServers,
    shareOrchestratorSandbox: patch.shareOrchestratorSandbox ?? current.shareOrchestratorSandbox,
    sandboxIdleStopMinutes:
      patch.sandboxIdleStopMinutes === undefined
        ? current.sandboxIdleStopMinutes
        : patch.sandboxIdleStopMinutes,
    sandboxImage: patch.sandboxImage === undefined ? current.sandboxImage : patch.sandboxImage,
    ...sandboxResourcePatch(current.sandboxResources, patch.sandboxResources),
    merges: {
      agentMerges: patch.merges?.agentMerges ?? current.merges.agentMerges,
      requireApprovedReview:
        patch.merges?.requireApprovedReview ?? current.merges.requireApprovedReview,
      defaultMethod: patch.merges?.defaultMethod ?? current.merges.defaultMethod,
      approvalsToMerge: patch.merges?.approvalsToMerge ?? current.merges.approvalsToMerge,
    },
  };
}

/**
 * Returns the agent a role of a project starts with.
 *
 * @param settings - The project's settings, or null for a session without project.
 * @param role - The role.
 * @returns The project's agent for the role, or {@link FALLBACK_ROLE_AGENT}.
 */
export function projectRoleAgent(settings: ProjectSettings | null, role: SessionRole): RoleAgent {
  return settings === null ? FALLBACK_ROLE_AGENT : settings.agents[role];
}

/**
 * Resolves a disabled Fake role against the catalog in its advertised order.
 * @param agent - The role's saved or default settings.
 * @param catalog - The caller's driver choices.
 * @returns The role agent, or undefined if Fake is off and no driver is available.
 */
export function catalogRoleAgent(
  agent: RoleAgent,
  catalog: readonly DriverInfo[],
): RoleAgent | undefined {
  if (agent.driver !== 'fake' || catalog.some(({ id }) => id === 'fake')) return agent;
  const first = catalog.find(
    ({ available, models, explicitModelRequired }) =>
      available && (!explicitModelRequired || models.length > 0),
  );
  return first === undefined
    ? undefined
    : resolveSessionAgent(
        {
          driver: first.id,
          model: first.explicitModelRequired ? (first.models[0]?.id ?? null) : null,
        },
        agent,
      );
}

/**
 * Schema of the agent choices a new session makes for itself; an absent
 * field inherits the project's agent for the session's role.
 *
 * @remarks
 * `null` is a choice, not an absence: a `null` model or effort asks for the
 * driver's default even when the project names one. An automation stores
 * its agent this way, so a change of the project's worker agent reaches
 * the automation's next runs for the fields it left open.
 */
export const SessionAgentChoiceSchema = z.object({
  accountId: IdSchema.nullable().optional(),
  driver: AgentDriverIdSchema.optional(),
  model: ModelIdSchema.nullable().optional(),
  effort: AgentEffortSchema.nullable().optional(),
  approvalMode: ApprovalModeSchema.optional(),
});

/** Agent choices of a new session, see {@link SessionAgentChoiceSchema}. */
export type SessionAgentChoice = z.infer<typeof SessionAgentChoiceSchema>;

/**
 * Resolves the agent a new session runs with, from its own choices and the
 * agent of its role in its project.
 *
 * @remarks
 * The rule every way of creating a session follows (`POST /api/sessions`,
 * the orchestrator's home, `create_worker`, a review run, an automation):
 * a field the session chose wins; an absent one inherits the role's, except
 * that a model belongs to a driver and an effort to a model:
 * - `driver`: the choice, else the role's;
 * - `model`: the choice, else the role's when the driver is the role's,
 *   else null (the chosen driver's default);
 * - `effort`: the choice, else the role's when driver and model are the
 *   role's, else null;
 * - `approvalMode`: the choice, else the role's.
 *
 * A session without project inherits {@link FALLBACK_ROLE_AGENT}, which
 * gives what such a session got before project settings existed.
 *
 * @param choice - Fields the session chose ({@link chosenAgentFields} for a REST body).
 * @param roleAgent - The role's agent ({@link projectRoleAgent}).
 * @returns The agent the session starts with.
 */
export function resolveSessionAgent(choice: SessionAgentChoice, roleAgent: RoleAgent): RoleAgent {
  const driver = choice.driver ?? roleAgent.driver;
  const sameDriver = driver === roleAgent.driver;
  const model = choice.model !== undefined ? choice.model : sameDriver ? roleAgent.model : null;
  const sameModel = sameDriver && model === roleAgent.model;
  return {
    driver,
    model,
    effort: choice.effort !== undefined ? choice.effort : sameModel ? roleAgent.effort : null,
    approvalMode:
      choice.approvalMode ?? (driver === 'aider' ? 'auto_approve' : roleAgent.approvalMode),
  };
}

/**
 * Tells whether a role agent is the one a project stores for a role it never
 * set ({@link FALLBACK_ROLE_AGENT}): saving settings stores the whole
 * normalized settings, so an unset role reads back as that agent.
 *
 * @param agent - A role agent.
 * @returns True for the fallback agent.
 */
export function isUnsetRoleAgent(agent: RoleAgent): boolean {
  return (
    agent.driver === FALLBACK_ROLE_AGENT.driver &&
    agent.model === FALLBACK_ROLE_AGENT.model &&
    agent.effort === FALLBACK_ROLE_AGENT.effort &&
    agent.approvalMode === FALLBACK_ROLE_AGENT.approvalMode
  );
}

/**
 * The agent a role of a project offers to a new session, as the app shows it:
 * {@link projectRoleAgent}, except that a role the project never set offers
 * {@link NEW_SESSION_APPROVAL_MODE} instead of the stored legacy mode.
 *
 * @remarks
 * Before the workspace's maximum approval mode: the server clamps a
 * defaulted mode to it ({@link newSessionApprovalMode}).
 *
 * @param settings - The project's settings, or null for a session without project.
 * @param role - The role.
 * @returns The role's agent for a new session.
 */
export function offeredRoleAgent(settings: ProjectSettings | null, role: SessionRole): RoleAgent {
  const agent = projectRoleAgent(settings, role);
  return isUnsetRoleAgent(agent) ? { ...agent, approvalMode: NEW_SESSION_APPROVAL_MODE } : agent;
}

/**
 * The approval mode the server writes for a new session that did not choose
 * one, or undefined to leave {@link resolveSessionAgent} as it is.
 *
 * @remarks
 * - a chosen mode is kept (a mode above the workspace's maximum is still
 *   refused at start, as before);
 * - an Aider session keeps `auto_approve`, the only mode it runs in, unless
 *   its source or parent runs in a lower mode: it then gets that mode, and
 *   its start is refused (Aider needs Never ask);
 * - a role the project set keeps its stored mode;
 * - a role it never set, and a session without project, get
 *   {@link NEW_SESSION_APPROVAL_MODE} lowered to the workspace's maximum.
 *
 * A continuation (hand-off) is then capped by its source session's mode, so
 * a session never hands another a more permissive mode than its own.
 *
 * @param choice - What the session chose, after the server picked a driver.
 * @param roleAgent - The role's stored agent ({@link projectRoleAgent}).
 * @param limits - The workspace's maximum approval mode, and the mode of the
 *   session a continuation comes from.
 * @returns The mode to write, or undefined.
 */
export function newSessionApprovalMode(
  choice: SessionAgentChoice,
  roleAgent: RoleAgent,
  limits: { policyMax?: ApprovalMode | undefined; sourceMode?: ApprovalMode | undefined },
): ApprovalMode | undefined {
  if (choice.approvalMode !== undefined) return undefined;
  if ((choice.driver ?? roleAgent.driver) === 'aider') {
    // Aider runs only in Never ask: a source or parent below it cannot hand
    // it that mode; its own mode then makes the start refused.
    return limits.sourceMode !== undefined &&
      approvalModeRank('auto_approve') > approvalModeRank(limits.sourceMode)
      ? limits.sourceMode
      : undefined;
  }
  const mode = isUnsetRoleAgent(roleAgent)
    ? clampApprovalMode(NEW_SESSION_APPROVAL_MODE, limits.policyMax)
    : roleAgent.approvalMode;
  return clampApprovalMode(mode, limits.sourceMode);
}

/** The agent fields of a parsed request body, see {@link chosenAgentFields}. */
export interface ParsedAgentFields {
  /** Parsed account selection. */
  accountId?: string | null | undefined;
  /** Parsed driver. */
  driver?: RoleAgent['driver'] | undefined;
  /** Parsed model. */
  model: RoleAgent['model'];
  /** Parsed effort. */
  effort: RoleAgent['effort'];
  /** Parsed approval mode. */
  approvalMode: RoleAgent['approvalMode'];
}

/** The agent fields a session creation body may hold. */
const AGENT_FIELDS = ['accountId', 'driver', 'model', 'effort', 'approvalMode'] as const;

/**
 * Keeps, from a parsed creation body, the agent fields its raw JSON holds.
 *
 * @remarks
 * Creation schemas can fill absent fields with their defaults, so the parsed body cannot tell "not
 * chosen" from a choice equal to the default. The raw body can: a key that
 * is present (even `null`) is a choice. The server passes the result to
 * {@link resolveSessionAgent}.
 *
 * @param body - The request's decoded JSON, as received.
 * @param parsed - The same body after parsing.
 * @returns The parsed values of the agent fields present in `body`.
 */
export function chosenAgentFields(body: unknown, parsed: ParsedAgentFields): SessionAgentChoice {
  const choice: SessionAgentChoice = {};
  if (body === null || typeof body !== 'object') return choice;
  for (const field of AGENT_FIELDS) {
    if (Object.hasOwn(body, field)) Object.assign(choice, { [field]: parsed[field] });
  }
  return choice;
}

/**
 * Why an agent setting is refused against the driver catalog.
 *
 * @remarks
 * - `driver_unavailable`: the server cannot run this driver now
 *   (`DriverInfo.available` is false, or the catalog does not list it);
 * - `unknown_model`: the driver reported its models (`modelsSource` is
 *   `reported`) and this one is not among them. A static list is not
 *   trusted to be complete, so a model it does not list is accepted;
 * - `unsupported_effort`: the catalog lists the model (or, for a null
 *   model, the driver's default model) and its `supportedEfforts` do not
 *   include the effort.
 */
export const AGENT_SETTING_PROBLEM_CODES = [
  'driver_unavailable',
  'unknown_model',
  'unsupported_effort',
] as const;

/** Schema of an agent setting problem code. */
export const AgentSettingProblemCodeSchema = z.enum(AGENT_SETTING_PROBLEM_CODES);

/** Why an agent setting is refused, see {@link AGENT_SETTING_PROBLEM_CODES}. */
export type AgentSettingProblemCode = z.infer<typeof AgentSettingProblemCodeSchema>;

/** Schema of a problem {@link checkAgentSettings} found. */
export const AgentSettingProblemSchema = z.object({
  /** The role whose agent it is, or null for an automation's agent. */
  role: SessionRoleSchema.nullable(),
  /** The field refused. */
  field: z.enum(['driver', 'model', 'effort']),
  code: AgentSettingProblemCodeSchema,
});

/** A problem of an agent setting. */
export type AgentSettingProblem = z.infer<typeof AgentSettingProblemSchema>;

/**
 * Checks an agent against the server's driver catalog (`GET /api/drivers`).
 *
 * @remarks
 * Applied by the server to each role a settings change names, and to the
 * resolved agent of an automation when it is saved; the browser can apply
 * it before saving. No model name is written here: the catalog is the only
 * source ({@link AGENT_SETTING_PROBLEM_CODES} for the rules).
 *
 * @param agent - Driver, model and effort to check.
 * @param drivers - The driver catalog.
 * @param role - Role the agent is for, or null; copied into each problem.
 * @returns The problems, empty when the agent is accepted.
 */
export function checkAgentSettings(
  agent: Pick<RoleAgent, 'driver' | 'model' | 'effort'>,
  drivers: readonly DriverInfo[],
  role: SessionRole | null = null,
): AgentSettingProblem[] {
  const driver = drivers.find((candidate) => candidate.id === agent.driver);
  if (driver?.available !== true) return [{ role, field: 'driver', code: 'driver_unavailable' }];
  const problems: AgentSettingProblem[] = [];
  const listed: AgentModel | undefined =
    agent.model === null
      ? driver.models.find((model) => model.isDefault)
      : driver.models.find((model) => model.id === agent.model);
  if (agent.model !== null && listed === undefined && driver.modelsSource === 'reported') {
    problems.push({ role, field: 'model', code: 'unknown_model' });
  }
  if (
    agent.effort !== null &&
    listed !== undefined &&
    !listed.supportedEfforts.includes(agent.effort)
  ) {
    problems.push({ role, field: 'effort', code: 'unsupported_effort' });
  }
  return problems;
}
