import {
  DEFAULT_APPROVAL_MODE,
  type AgentEffort,
  type ApprovalMode,
  type SessionEvent,
  type SessionSummary,
} from '@app/protocol';

/*
 * The agent settings a session runs with (model, effort, approval mode),
 * folded from its events, plus the changes the user sent that the runner has
 * not applied yet.
 */

/** Model, effort and approval mode of a session. */
export interface AgentSettings {
  /** Model id; null: the driver's default. */
  model: string | null;
  /** Effort; null: the default. */
  effort: AgentEffort | null;
  /** How permission requests are treated. */
  approvalMode: ApprovalMode;
}

/** A change of settings, as `POST /api/sessions/:id/config` takes it. */
export interface SettingsChange {
  /** New model; null: the default; absent: unchanged. */
  model?: string | null;
  /** New effort; null: the default; absent: unchanged. */
  effort?: AgentEffort | null;
  /** New approval mode; absent: unchanged. */
  approvalMode?: ApprovalMode;
}

/** Settings of a session that never chose any. */
export const DEFAULT_SETTINGS: AgentSettings = {
  model: null,
  effort: null,
  approvalMode: DEFAULT_APPROVAL_MODE,
};

/**
 * The settings the API reports for a session.
 *
 * @param session - The session, or undefined while loading.
 * @returns Its settings, or the defaults.
 */
export function settingsOfSession(
  session: Pick<SessionSummary, 'model' | 'effort' | 'approvalMode'> | undefined,
): AgentSettings {
  if (session === undefined) return DEFAULT_SETTINGS;
  return { model: session.model, effort: session.effort, approvalMode: session.approvalMode };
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
  };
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
 * @param events - The session's events, in seq order.
 * @param base - The snapshot's settings.
 * @returns The settings in effect.
 */
export function foldSettings(events: readonly SessionEvent[], base: AgentSettings): AgentSettings {
  let settings = base;
  for (const event of events) {
    if (event.type === 'session.created') {
      const { model, effort, approvalMode } = event.payload;
      settings = applySettingsChange(settings, { model, effort, approvalMode });
    } else if (event.type === 'session.configured') {
      const { model, effort, approvalMode } = event.payload;
      settings = { model, effort, approvalMode };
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
