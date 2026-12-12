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
  pending: { model: boolean; effort: boolean; approvalMode: boolean };
  /** Error of the last change, or null. */
  error: unknown;
  /** Sends a change (`POST /api/sessions/:id/config`), shown at once. */
  change: (change: SettingsChange) => void;
  /** Hides the error. */
  dismissError: () => void;
}

/**
 * Model, effort and approval mode of a live session, and how to change them.
 *
 * @remarks
 * The settings in effect are folded from the events (`session.created`,
 * then each `session.configured`), starting from the snapshot. A change is
 * shown at once and kept until the `session.configured` naming its command
 * arrives; a refused request drops it and reports the error.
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
  const nextId = useRef(0);
  // Hook-level callbacks run for every call (per-call ones only for the last).
  const mutation = useMutation({
    mutationFn: ({ change }: { id: number; change: SettingsChange }) =>
      configureSession(sessionId, change),
    onSuccess: ({ commandId }, { id }) => {
      setPending((current) =>
        current.map((entry) => (entry.id === id ? { ...entry, commandId } : entry)),
      );
    },
    onError: (_error, { id }) => {
      setPending((current) => current.filter((entry) => entry.id !== id));
    },
  });
  const base = settingsOfSession(session);
  const folded = useMemo(
    () => foldSettings(events, base),
    // `base` is rebuilt each render: depend on its fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [events, base.model, base.effort, base.approvalMode],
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
    },
    error: mutation.error,
    change: (change) => {
      nextId.current += 1;
      const id = nextId.current;
      setPending((current) => [...current, { id, commandId: null, change }]);
      mutation.mutate({ id, change });
    },
    dismissError: () => {
      mutation.reset();
    },
  };
}
