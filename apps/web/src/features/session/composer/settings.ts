import {
  AGENT_OPTION_NAMES,
  applyAgentOptionsPatch,
  LEGACY_APPROVAL_MODE,
  normalizeAgentOptions,
  type AgentEffort,
  type AgentOptions,
  type AgentOptionsPatch,
  type ApprovalMode,
  type SessionEvent,
  type SessionSummary,
} from '@app/protocol';

/*
 * The agent settings a session runs with (model, effort, approval mode,
 * agent options),
 * folded from its events, plus the changes the user sent that the runner has
 * not applied yet.
 */

/** Model, effort, approval mode and agent options of a session. */
export interface AgentSettings {
  /** Model id; null: the driver's default. */
  model: string | null;
  /** Effort; null: the default. */
  effort: AgentEffort | null;
  /** How permission requests are treated. */
  approvalMode: ApprovalMode;
  /** Agent options that are on (fast mode, Ultracode, auto-compact window). */
  agentOptions: AgentOptions;
}

/** A change of settings, as `POST /api/sessions/:id/config` takes it. */
export interface SettingsChange {
  /** New model; null: the default; absent: unchanged. */
  model?: string | null;
  /** New effort; null: the default; absent: unchanged. */
  effort?: AgentEffort | null;
  /** New approval mode; absent: unchanged. */
  approvalMode?: ApprovalMode;
  /** Agent options to change; absent: unchanged. */
  agentOptions?: AgentOptionsPatch;
}

/** Settings of a session that never chose any. */
export const DEFAULT_SETTINGS: AgentSettings = {
  model: null,
  effort: null,
  approvalMode: LEGACY_APPROVAL_MODE,
  agentOptions: {},
};

/**
 * The settings the API reports for a session.
 *
 * @param session - The session, or undefined while loading.
 * @returns Its settings, or the defaults.
 */
export function settingsOfSession(
  session: Pick<SessionSummary, 'model' | 'effort' | 'approvalMode' | 'agentOptions'> | undefined,
): AgentSettings {
  if (session === undefined) return DEFAULT_SETTINGS;
  return {
    model: session.model,
    effort: session.effort,
    approvalMode: session.approvalMode,
    agentOptions: normalizeAgentOptions(session.agentOptions),
  };
}

/**
 * The `agentOptions` field of a request that creates a session.
 *
 * @param options - The options a form's picker holds.
 * @returns `{ agentOptions }` when an option is on, else nothing: a session
 *   without options is created as before.
 */
export function agentOptionsField(options: AgentOptions | null | undefined): {
  agentOptions?: AgentOptions;
} {
  const agentOptions = normalizeAgentOptions(options);
  return Object.keys(agentOptions).length === 0 ? {} : { agentOptions };
}

/**
 * Applies a change to settings.
 *
 * @param settings - Current settings.
 * @param change - Fields to change.
 * @returns The new settings.
 */
export function applySettingsChange(
  settings: AgentSettings,
  change: SettingsChange,
): AgentSettings {
  return {
    model: change.model === undefined ? settings.model : change.model,
    effort: change.effort === undefined ? settings.effort : change.effort,
    approvalMode: change.approvalMode ?? settings.approvalMode,
    agentOptions:
      change.agentOptions === undefined
        ? settings.agentOptions
        : applyAgentOptionsPatch(settings.agentOptions, change.agentOptions),
  };
}

/**
 * The change that turns one set of agent options into another.
 *
 * @param from - Options in effect.
 * @param to - Options wanted.
 * @returns A patch naming each option that differs (`false` or a `null`
 *   window to turn one off), or undefined when they are the same.
 */
export function agentOptionsPatch(
  from: AgentOptions,
  to: AgentOptions,
): AgentOptionsPatch | undefined {
  const before = normalizeAgentOptions(from);
  const after = normalizeAgentOptions(to);
  const patch: AgentOptionsPatch = {};
  for (const name of AGENT_OPTION_NAMES) {
    if (before[name] === after[name]) continue;
    if (name === 'autoCompactWindow') patch.autoCompactWindow = after.autoCompactWindow ?? null;
    else patch[name] = after[name] === true;
  }
  return Object.keys(patch).length === 0 ? undefined : patch;
}

/**
 * Folds the settings from a session's events: those `session.created` names,
 * then each `session.configured` (the whole configuration in effect).
 *
 * @remarks
 * The events are what the runner applied, so they win over the snapshot,
 * which is only the starting point (and the answer for sessions whose
 * `session.created` predates the settings).
 *
 * Agent options are taken from the snapshot up to `baseSeq`: the server
 * also clears them without an event (an accepted handoff, an attach to a
 * runner without agent options), so only newer events change them.
 *
 * @param events - The session's events, in seq order.
 * @param base - The snapshot's settings.
 * @param baseSeq - Last seq the snapshot covers (its `lastSeq`); 0: none.
 * @returns The settings in effect.
 */
export function foldSettings(
  events: readonly SessionEvent[],
  base: AgentSettings,
  baseSeq = 0,
): AgentSettings {
  let settings = base;
  for (const event of events) {
    const newer = event.seq > baseSeq;
    if (event.type === 'session.created') {
      const { model, effort, approvalMode, agentOptions } = event.payload;
      settings = applySettingsChange(settings, { model, effort, approvalMode });
      if (agentOptions !== undefined && newer) {
        settings = { ...settings, agentOptions: normalizeAgentOptions(agentOptions) };
      }
    } else if (event.type === 'session.configured') {
      const { model, effort, approvalMode, agentOptions } = event.payload;
      settings = {
        model,
        effort,
        approvalMode,
        agentOptions: newer ? normalizeAgentOptions(agentOptions) : settings.agentOptions,
      };
    }
  }
  return settings;
}

/**
 * Command ids of the `session.configure` commands the runner applied.
 *
 * @param events - The session's events.
 * @returns The ids.
 */
export function appliedConfigureCommands(events: readonly SessionEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type === 'session.configured') ids.add(event.payload.commandId);
  }
  return ids;
}

/**
 * Tells whether a session reported that its agent's own judgement is not
 * available in Auto (the runner's `approval_mode_fallback` notice), so the
 * fixed rule decides, until the settings change or the agent restarts (the
 * runner then asks the agent again).
 *
 * @param events - The session's events, in seq order.
 * @returns True when the fixed rule decides in Auto.
 */
export function ruleDecidesInAuto(events: readonly SessionEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.type === 'agent.error' && event.payload.code === 'approval_mode_fallback')
      return true;
    if (event.type === 'session.configured' || event.type === 'session.ready') return false;
  }
  return false;
}
