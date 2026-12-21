import { z } from 'zod';
import { AGENT_DRIVER_IDS, type AgentDriverId } from './common.js';
import { AGENT_ICONS, type AgentIcon } from './agent-icons.js';

/*
 * Agent settings a session runs with and the composer's pickers offer:
 * model, reasoning effort and approval mode, and the model catalog of a
 * driver.
 */

/**
 * Reasoning effort levels, from least to most.
 *
 * @remarks
 * "Default" is not a level: a session whose effort is `null` uses the
 * driver's (or the model's) own default, and the picker shows "Default".
 */
export const AGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

/** Schema of a reasoning effort level. */
export const AgentEffortSchema = z.enum(AGENT_EFFORTS);

/** A reasoning effort level, see {@link AGENT_EFFORTS}. */
export type AgentEffort = z.infer<typeof AgentEffortSchema>;

/** Labels of the effort levels, as the composer shows them. */
export const AGENT_EFFORT_LABELS: Readonly<Record<AgentEffort, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Xhigh',
};

/** Label shown for a `null` effort or model (the driver's default). */
export const DEFAULT_SETTING_LABEL = 'Default';

/** Maximum length of a model identifier, in characters. */
export const MAX_MODEL_ID_LENGTH = 200;

/**
 * Schema of a model identifier, as the driver understands it.
 *
 * @remarks
 * Opaque to the server: a Claude Code alias (`opus`), a full model id or a
 * Codex model name. `null` (where allowed) means the driver's default model.
 */
export const ModelIdSchema = z.string().trim().min(1).max(MAX_MODEL_ID_LENGTH);

/** Schema of a model a driver can run, as listed by the model picker. */
export const AgentModelSchema = z.object({
  /** Identifier passed to the driver. */
  id: ModelIdSchema,
  /** Name shown to the user, for example "Opus 5.5 (1M context)". */
  label: z.string().min(1).max(200),
  /** True for the model the driver uses when the session's model is `null`. */
  isDefault: z.boolean().default(false),
  /** False for models the provider places outside its primary picker. */
  featured: z.boolean().optional(),
  /** Effort levels the model accepts, in `AGENT_EFFORTS` order; empty when it has none. */
  supportedEfforts: z.array(AgentEffortSchema).max(AGENT_EFFORTS.length).default([]),
});

/** A model a driver can run. */
export type AgentModel = z.infer<typeof AgentModelSchema>;

/** Most models one catalog may list. */
export const MAX_AGENT_MODELS = 100;

/**
 * Where a driver's model list comes from.
 *
 * @remarks
 * `static`: the server's built-in fallback list, used until a runner reported
 * one. `reported`: the list the driver itself returned in a sandbox (an
 * `agent.models` event), which wins once known.
 */
export const MODEL_LIST_SOURCES = ['static', 'reported'] as const;

/** Schema of a model list source. */
export const ModelListSourceSchema = z.enum(MODEL_LIST_SOURCES);

/** Where a model list comes from, see {@link MODEL_LIST_SOURCES}. */
export type ModelListSource = z.infer<typeof ModelListSourceSchema>;

/**
 * Approval modes: how the runner treats a permission request from the agent.
 *
 * @remarks
 * `approve_for_me` asks before risky tools (allows only reads, searches and
 * thinking). `auto` runs safe tools (also edits and moves inside the
 * workspace) and asks for the rest. `auto_approve` never asks. The exact rule
 * is {@link decideApproval}.
 */
export const APPROVAL_MODES = ['approve_for_me', 'auto', 'auto_approve'] as const;

/** Schema of an approval mode. */
export const ApprovalModeSchema = z.enum(APPROVAL_MODES);

/** An approval mode, see {@link APPROVAL_MODES}. */
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

/**
 * Approval mode of a session that never chose one (sessions created before
 * approval modes existed, and requests that omit it): the most cautious one.
 */
export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'approve_for_me';

/**
 * Ranks an approval mode by how much it lets through without asking.
 *
 * @remarks
 * {@link APPROVAL_MODES} is in that order: every mode allows what the one
 * before it allows, and more. Used to compare two modes, for example so a
 * session never hands another one a more permissive mode than its own.
 *
 * @param mode - An approval mode.
 * @returns 0 for the most cautious mode, growing with what the mode allows.
 */
export function approvalModeRank(mode: ApprovalMode): number {
  return APPROVAL_MODES.indexOf(mode);
}

/** Label and one-line description of each approval mode, as the composer menu shows them. */
export const APPROVAL_MODE_INFO: Readonly<
  Record<ApprovalMode, { label: string; description: string }>
> = {
  approve_for_me: { label: 'Approve for me', description: 'Asks before risky tools' },
  auto: { label: 'Auto', description: 'Runs safe tools, asks for the rest' },
  auto_approve: { label: 'Auto-approve', description: 'Never asks' },
};

/** Display metadata shared by a runner driver and its UI. */
export interface AgentDriverDefinition {
  /** Driver name shown in pickers and badges. */
  readonly label: string;
  /** Driver icon shown next to its name or model: a brand mark, or the fake driver's glyph. */
  readonly icon: AgentIcon;
}

/** Display definition of each driver, keyed by its protocol id. */
export const AGENT_DRIVER_DEFINITIONS: Readonly<Record<AgentDriverId, AgentDriverDefinition>> = {
  fake: { label: 'Fake agent', icon: AGENT_ICONS.fake },
  'claude-code': { label: 'Claude Code', icon: AGENT_ICONS.claudeCode },
  codex: { label: 'Codex', icon: AGENT_ICONS.codex },
  'gemini-cli': { label: 'Gemini CLI', icon: AGENT_ICONS.gemini },
  opencode: { label: 'OpenCode', icon: AGENT_ICONS.opencode },
  aider: { label: 'Aider', icon: AGENT_ICONS.aider },
};

/** Driver labels for consumers that only need names. */
export const AGENT_DRIVER_LABELS: Readonly<Record<AgentDriverId, string>> = Object.fromEntries(
  AGENT_DRIVER_IDS.map((id) => [id, AGENT_DRIVER_DEFINITIONS[id].label]),
) as Record<AgentDriverId, string>;
