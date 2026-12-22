import type { SessionDetail, SessionEvent } from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { configureSession } from './api';
import {
  appliedConfigureCommands,
  applySettingsChange,
  foldSettings,
  settingsOfSession,
  type AgentSettings,
  type SettingsChange,
} from './settings';

/** A change sent to the server that the runner has not applied yet. */
interface PendingChange {
  /** Local id. */
  id: number;
  /** Command id once the server accepted it; null while the request runs. */
  commandId: string | null;
  /** What changes. */
  change: SettingsChange;
}

/** Value of {@link useSessionSettings}. */
export interface SessionSettings {
  /** Settings to show: those in effect, with the changes not applied yet on top. */
  settings: AgentSettings;
  /**
   * Whether a change is on its way to the runner: sent, or accepted by the
   * server, without the `session.configured` naming it yet. New prompts wait
   * meanwhile, so a turn never starts under the mode being replaced.
   */
  applying: boolean;
  /** Which settings such a change touches. */
  pending: { model: boolean; effort: boolean; approvalMode: boolean; agentOptions: boolean };
  /**
   * Error of the last refused change, or null. Kept until dismissed or until
   * a later change of the same settings is accepted, even when other changes
   * were sent after it.
   */
  error: unknown;
  /** Sends a change (`POST /api/sessions/:id/config`), shown at once. */
  change: (change: SettingsChange) => void;
  /** Hides the error. */
  dismissError: () => void;
}

/**
 * The settings a change touches.
 *
 * @param change - The change.
 * @returns Its defined fields.
 */
function changedFields(change: SettingsChange): (keyof SettingsChange)[] {
  return (['model', 'effort', 'approvalMode', 'agentOptions'] as const).filter(
    (field) => change[field] !== undefined,
  );
}

/**
 * Model, effort, approval mode and agent options of a live session, and how
 * to change them.
 *
 * @remarks
 * The settings in effect are folded from the events (`session.created`,
 * then each `session.configured`), starting from the snapshot. A change is
 * shown at once and kept until the `session.configured` naming its command
 * arrives; a refused request drops it and reports the error (kept until
 * dismissed, or until the same settings are changed successfully). Changes are
 * sent one at a time, each once the previous request settled, so the server
 * queues the commands (and the runner applies them) in the order chosen: two
 * quick approval changes can never end on the first.
 *
 * @param sessionId - Session id.
 * @param session - The session snapshot, undefined while loading.
 * @param events - The session's events, in seq order.
 * @returns The settings, the change action and its state.
 */
export function useSessionSettings(
  sessionId: string,
  session: SessionDetail | undefined,
  events: readonly SessionEvent[],
): SessionSettings {
  const [pending, setPending] = useState<PendingChange[]>([]);
  const [failure, setFailure] = useState<{
    error: unknown;
    fields: (keyof SettingsChange)[];
  } | null>(null);
  const nextId = useRef(0);
  // Changes not sent yet, in the order chosen, and whether a request runs.
  const unsent = useRef<{ id: number; change: SettingsChange }[]>([]);
  const inFlight = useRef(false);
  // Hook-level callbacks run for every call (per-call ones only for the last)
  // and even after `reset()`.
  const mutation = useMutation({
    mutationFn: ({ change }: { id: number; change: SettingsChange }) =>
      configureSession(sessionId, change),
    onSuccess: ({ commandId }, { id, change }) => {
      setPending((current) =>
        current.map((entry) => (entry.id === id ? { ...entry, commandId } : entry)),
      );
      // The failed settings were chosen again and accepted: the notice is moot.
      const fields = changedFields(change);
      setFailure((current) =>
        current !== null && current.fields.every((field) => fields.includes(field))
          ? null
          : current,
      );
    },
    onError: (error, { id, change }) => {
      // Recorded here: the next queued request replaces the observer's error.
      setFailure({ error, fields: changedFields(change) });
      setPending((current) => current.filter((entry) => entry.id !== id));
    },
    onSettled: () => {
      inFlight.current = false;
      sendNext();
    },
  });
  const { mutate } = mutation;
  /** Sends the oldest unsent change, unless a request is still running. */
  function sendNext(): void {
    if (inFlight.current) return;
    const next = unsent.current.shift();
    if (next === undefined) return;
    inFlight.current = true;
    mutate(next);
  }
  const base = settingsOfSession(session);
  const baseOptions = JSON.stringify(base.agentOptions);
  const baseSeq = session?.lastSeq ?? 0;
  const folded = useMemo(
    () => foldSettings(events, base, baseSeq),
    // `base` is rebuilt each render: depend on its fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [events, base.model, base.effort, base.approvalMode, baseOptions, baseSeq],
  );
  const applied = useMemo(() => appliedConfigureCommands(events), [events]);
  const live = pending.filter((entry) => entry.commandId === null || !applied.has(entry.commandId));
  const settings = live.reduce(
    (current, entry) => applySettingsChange(current, entry.change),
    folded,
  );

  return {
    settings,
    applying: live.length > 0,
    pending: {
      model: live.some((entry) => entry.change.model !== undefined),
      effort: live.some((entry) => entry.change.effort !== undefined),
      approvalMode: live.some((entry) => entry.change.approvalMode !== undefined),
      agentOptions: live.some((entry) => entry.change.agentOptions !== undefined),
    },
    error: failure?.error ?? null,
    change: (change) => {
      nextId.current += 1;
      const id = nextId.current;
      setPending((current) => [...current, { id, commandId: null, change }]);
      unsent.current.push({ id, change });
      sendNext();
    },
    dismissError: () => {
      setFailure(null);
    },
  };
}
