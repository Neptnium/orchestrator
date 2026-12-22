import { z } from 'zod';
import { AGENT_DRIVER_IDS, type AgentDriverId } from './common.js';
import { AGENT_ICONS, type AgentIcon } from './agent-icons.js';

/*
 * Agent settings a session runs with and the composer's pickers offer:
 * model, reasoning effort, approval mode and agent options (fast mode,
 * Ultracode, auto-compact window), and the model catalog of a driver.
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
  /**
   * Agent options the model accepts (see {@link AgentModelOptionsSchema});
   * absent: none, or not known yet (a driver may learn them only once the
   * model was selected).
   */
  supportedOptions: z.lazy(() => AgentModelOptionsSchema).optional(),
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
 * Approval mode of a session that never recorded one: sessions created
 * before approval modes existed, whose events and rows carry none, and the
 * stored project role an older version filled in. The most cautious mode,
 * for ever: nothing already stored or running becomes more permissive.
 */
export const LEGACY_APPROVAL_MODE: ApprovalMode = 'approve_for_me';

/**
 * Approval mode a NEW session gets when neither it nor its project's role
 * chose one, clamped by the workspace's maximum approval mode
 * ({@link clampApprovalMode}). In `auto`, Claude Code's own auto mode
 * decides where it is available, else {@link decideApproval}.
 */
export const NEW_SESSION_APPROVAL_MODE: ApprovalMode = 'auto';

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

/**
 * Lowers an approval mode to a maximum.
 *
 * @param mode - The mode wanted.
 * @param max - The most permissive mode allowed, or undefined for no maximum.
 * @returns `mode`, or `max` when `mode` allows more.
 */
export function clampApprovalMode(mode: ApprovalMode, max: ApprovalMode | undefined): ApprovalMode {
  return max !== undefined && approvalModeRank(mode) > approvalModeRank(max) ? max : mode;
}

/** Label and one-line description of each approval mode, as the composer menu shows them. */
export const APPROVAL_MODE_INFO: Readonly<
  Record<ApprovalMode, { label: string; description: string }>
> = {
  approve_for_me: {
    label: 'Ask me',
    description: 'Asks before anything that changes a file, runs a command or uses the network',
  },
  // The fixed rule (`decideApproval`); see `approvalModeDescription` for an
  // agent that judges by itself.
  auto: { label: 'Auto', description: 'Edits run; commands, deletions and network ask you' },
  auto_approve: { label: 'Never ask', description: 'Runs everything without asking' },
};

/**
 * Drivers whose agent judges by itself which actions are safe in the `auto`
 * approval mode (Claude Code's auto mode), where it is available. For the
 * others, and where it is not, {@link decideApproval} decides.
 */
export const AGENT_DECIDES_IN_AUTO: ReadonlySet<AgentDriverId> = new Set(['claude-code']);

/**
 * Description of `auto` where Claude Code's own auto mode decides: its three
 * outcomes, and the cost of its checks on an API key.
 */
export const AGENT_AUTO_DESCRIPTION =
  'Claude Code judges each action: safe ones run, unclear ones ask you, dangerous ones are refused and you are told. With an API key, these checks are billed as usage.';

/**
 * The one-line description of an approval mode for an agent: in `auto`,
 * whether the agent's own judgement or the fixed rule decides.
 *
 * @param mode - The approval mode.
 * @param driver - The session's or role's agent, when known.
 * @param ruleDecides - True when the session reported that the agent's own
 *   judgement is not available (its `approval_mode_fallback` notice).
 * @returns The description.
 */
export function approvalModeDescription(
  mode: ApprovalMode,
  driver?: AgentDriverId,
  ruleDecides = false,
): string {
  if (
    mode === 'auto' &&
    !ruleDecides &&
    driver !== undefined &&
    AGENT_DECIDES_IN_AUTO.has(driver)
  ) {
    return AGENT_AUTO_DESCRIPTION;
  }
  return APPROVAL_MODE_INFO[mode].description;
}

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

/**
 * Auto-compact windows a session can ask for, smallest first.
 *
 * @remarks
 * The size of the conversation at which Claude Code compacts it on its own
 * (its `autoCompactWindow` setting), not the model's context window: `1m`
 * only makes a difference on a model with a 1M-token window. Absent (the
 * picker's "Auto"): the agent's own threshold.
 */
export const AUTO_COMPACT_WINDOWS = ['200k', '500k', '1m'] as const;

/** Schema of an auto-compact window. */
export const AutoCompactWindowSchema = z.enum(AUTO_COMPACT_WINDOWS);

/** An auto-compact window, see {@link AUTO_COMPACT_WINDOWS}. */
export type AutoCompactWindow = z.infer<typeof AutoCompactWindowSchema>;

/** Size in tokens of each auto-compact window, as the agent's setting takes it. */
export const AUTO_COMPACT_WINDOW_TOKENS: Readonly<Record<AutoCompactWindow, number>> = {
  '200k': 200_000,
  '500k': 500_000,
  '1m': 1_000_000,
};

/** Labels of the auto-compact windows, as the model picker shows them. */
export const AUTO_COMPACT_WINDOW_LABELS: Readonly<Record<AutoCompactWindow, string>> = {
  '200k': '200k',
  '500k': '500k',
  '1m': '1M',
};

/** Label of an absent auto-compact window (the agent's own threshold). */
export const AUTO_COMPACT_AUTO_LABEL = 'Auto';

/**
 * Names of the agent options, in the order the picker shows them.
 *
 * @remarks
 * `fastMode`: faster output from the same model, billed at a higher rate
 * (Claude Code's fast mode, Codex's `priority` service tier).
 * `ultracode`: Claude Code's standing dynamic workflows at any effort level.
 * `autoCompactWindow`: see {@link AUTO_COMPACT_WINDOWS}.
 */
export const AGENT_OPTION_NAMES = ['fastMode', 'ultracode', 'autoCompactWindow'] as const;

/** Name of an agent option, see {@link AGENT_OPTION_NAMES}. */
export type AgentOptionName = (typeof AGENT_OPTION_NAMES)[number];

/**
 * Schema of the agent options a session runs with.
 *
 * @remarks
 * Every field is optional and an absent one is off (`fastMode`,
 * `ultracode`) or "Auto" (`autoCompactWindow`), so `{}` is the default and
 * older payloads parse unchanged. Stored and sent normalized (see
 * {@link normalizeAgentOptions}): only options that are on.
 */
export const AgentOptionsSchema = z.object({
  /** True: fast mode on. */
  fastMode: z.boolean().optional(),
  /** True: Ultracode on. */
  ultracode: z.boolean().optional(),
  /** Auto-compact window; absent: "Auto". */
  autoCompactWindow: AutoCompactWindowSchema.optional(),
});

/** Agent options a session runs with, see {@link AgentOptionsSchema}. */
export type AgentOptions = z.infer<typeof AgentOptionsSchema>;

/**
 * Schema of a change to a session's agent options, at least one field.
 *
 * @remarks
 * Absent fields keep their value; `false` turns a toggle off and a `null`
 * `autoCompactWindow` goes back to "Auto".
 */
export const AgentOptionsPatchSchema = z
  .object({
    fastMode: z.boolean().optional(),
    ultracode: z.boolean().optional(),
    autoCompactWindow: AutoCompactWindowSchema.nullable().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, 'No agent option to change');

/** A change to a session's agent options, see {@link AgentOptionsPatchSchema}. */
export type AgentOptionsPatch = z.infer<typeof AgentOptionsPatchSchema>;

/**
 * Schema of the agent options a model accepts, as its catalog entry
 * advertises them.
 *
 * @remarks
 * Absent fields: not accepted. A picker shows only what the selected model
 * accepts, and the server refuses to turn on anything else.
 */
export const AgentModelOptionsSchema = z.object({
  /** True when the model has a fast mode. */
  fastMode: z.boolean().optional(),
  /** True when the model takes Ultracode. */
  ultracode: z.boolean().optional(),
  /** Auto-compact windows the model takes; absent or empty: only "Auto". */
  autoCompactWindows: z.array(AutoCompactWindowSchema).max(AUTO_COMPACT_WINDOWS.length).optional(),
});

/** Agent options a model accepts, see {@link AgentModelOptionsSchema}. */
export type AgentModelOptions = z.infer<typeof AgentModelOptionsSchema>;

/**
 * Agent options each driver can apply at all, whatever the model.
 *
 * @remarks
 * Claude Code takes all three (ACP config options `fast` and `ultracode`,
 * setting `autoCompactWindow`). Codex only has fast mode (service tier
 * `priority`): its context window is set when the thread starts and its
 * model list does not say which sizes a model allows, and its counterpart
 * of Ultracode is an effort level (`ultra`). The fake driver takes all three
 * for tests. Other drivers take none.
 */
export const AGENT_DRIVER_OPTIONS: Readonly<Record<AgentDriverId, readonly AgentOptionName[]>> = {
  fake: AGENT_OPTION_NAMES,
  'claude-code': AGENT_OPTION_NAMES,
  codex: ['fastMode'],
  'gemini-cli': [],
  opencode: [],
  aider: [],
};

/**
 * Keeps only the options that are on.
 *
 * @param options - Agent options, possibly with `false` toggles.
 * @returns The same options without `false` or absent values, so that equal
 * selections compare equal.
 */
export function normalizeAgentOptions(options: AgentOptions | null | undefined): AgentOptions {
  const normalized: AgentOptions = {};
  if (options?.fastMode === true) normalized.fastMode = true;
  if (options?.ultracode === true) normalized.ultracode = true;
  if (options?.autoCompactWindow !== undefined) {
    normalized.autoCompactWindow = options.autoCompactWindow;
  }
  return normalized;
}

/**
 * Applies a change to a session's agent options.
 *
 * @param current - Options in effect.
 * @param patch - Fields to change; absent fields keep their value.
 * @returns The normalized options after the change.
 */
export function applyAgentOptionsPatch(
  current: AgentOptions | null | undefined,
  patch: AgentOptionsPatch | null | undefined,
): AgentOptions {
  const next: AgentOptions = { ...normalizeAgentOptions(current) };
  if (patch?.fastMode !== undefined) next.fastMode = patch.fastMode;
  if (patch?.ultracode !== undefined) next.ultracode = patch.ultracode;
  if (patch?.autoCompactWindow === null) delete next.autoCompactWindow;
  else if (patch?.autoCompactWindow !== undefined) {
    next.autoCompactWindow = patch.autoCompactWindow;
  }
  return normalizeAgentOptions(next);
}

/** Names shown in messages about an agent option. */
export const AGENT_OPTION_LABELS: Readonly<Record<AgentOptionName, string>> = {
  fastMode: 'Fast mode',
  ultracode: 'Ultracode',
  autoCompactWindow: 'Auto-compact window',
};

/**
 * Finds the first option that is on but that the driver or model does not
 * accept.
 *
 * @remarks
 * Options that are off never fail, so a session can always go back to the
 * defaults. When `model` is undefined (the catalog does not list it, or the
 * driver has not reported one yet) only the driver is checked: the runner
 * then refuses what the agent does not take, with an `agent.error`.
 *
 * @param driver - The session's driver.
 * @param model - The catalog entry of the selected model, when known.
 * @param options - Options the session asks for.
 * @returns A message for the user, or null when everything is accepted.
 */
export function agentOptionsProblem(
  driver: AgentDriverId,
  model: AgentModel | undefined,
  options: AgentOptions | null | undefined,
): string | null {
  const requested = normalizeAgentOptions(options);
  const driverLabel = AGENT_DRIVER_DEFINITIONS[driver].label;
  for (const name of AGENT_OPTION_NAMES) {
    if (requested[name] === undefined) continue;
    if (!AGENT_DRIVER_OPTIONS[driver].includes(name)) {
      return `${driverLabel} has no ${AGENT_OPTION_LABELS[name].toLowerCase()}`;
    }
    if (model === undefined) continue;
    const supported = model.supportedOptions;
    const window = requested.autoCompactWindow;
    const refused =
      name === 'autoCompactWindow'
        ? window !== undefined && !(supported?.autoCompactWindows ?? []).includes(window)
        : supported?.[name] !== true;
    if (refused) {
      const value =
        name === 'autoCompactWindow' && window !== undefined
          ? ` ${AUTO_COMPACT_WINDOW_LABELS[window]}`
          : '';
      return `${model.label} does not take ${AGENT_OPTION_LABELS[name].toLowerCase()}${value}`;
    }
  }
  return null;
}

/**
 * Writes a change of agent options as audit metadata (which takes no
 * objects), for example `["fastMode=on", "autoCompactWindow=auto"]`.
 *
 * @param patch - The change, as a `session.configure` carries it.
 * @returns One `name=value` entry per option the change sets.
 */
export function agentOptionsAuditValue(patch: AgentOptionsPatch): string[] {
  return AGENT_OPTION_NAMES.flatMap((name) => {
    const value = patch[name];
    if (value === undefined) return [];
    const text = value === null ? 'auto' : value === true ? 'on' : value === false ? 'off' : value;
    return [`${name}=${text}`];
  });
}
