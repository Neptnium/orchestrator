import {
  isTerminalSessionStatus,
  MAX_SESSION_TITLE_LENGTH,
  SessionTitleSchema,
  sessionDisplayTitle,
  type SessionStatus,
  type SessionSummary,
} from '@app/protocol';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { sessionAccess } from '../../lib/session-access';
import { sessionScope } from '../projects/project-stream';
import { projectKeys, useProjectAccess } from '../projects/queries';
import { useProjectStreamHub } from '../projects/use-project-stream';
import { deleteSession, renameSession, stopSession } from './api';
import { sessionKeys, writeSessionTitle } from './queries';

/**
 * Mutation key of a session's stop requests, read by {@link useStopRequested}.
 *
 * @param sessionId - Session.
 * @param sandboxId - Sandbox being stopped.
 * @returns The key.
 */
function stopSessionKey(sessionId: string, sandboxId: string | null | undefined) {
  return ['session', sessionId, 'stop', sandboxId] as const;
}

/**
 * Mutation stopping a session: the agent stops and the sandbox is removed;
 * the workspace stays until the session is deleted. The returned snapshot
 * replaces the cached session. It can still show the status from before the
 * stop until the runner detaches: {@link useStopRequested} covers that gap.
 *
 * @param sessionId - Session to stop.
 * @param sandboxId - Sandbox being stopped.
 * @returns The mutation.
 */
export function useStopSession(sessionId: string, sandboxId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: stopSessionKey(sessionId, sandboxId),
    // Kept once settled: useStopRequested reads it until the status shows the
    // stop, which cleanup scripts can delay past the default 5 minutes, and
    // after the Info panel that sent it has closed.
    gcTime: Infinity,
    mutationFn: () => stopSession(sessionId),
    onSuccess: (detail) => {
      queryClient.setQueryData(sessionKeys.session(sessionId), detail);
      void queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
    },
  });
}

/**
 * Whether a stop the user asked for is ahead of the session's status. The
 * server refuses input from the request on, but its status stays live until
 * the runner detaches (then `stopping`). True from the click until the
 * status turns `stopping` or terminal; false again if the request fails.
 *
 * @param sessionId - Session.
 * @param status - Its current status.
 * @param sandboxId - Current sandbox.
 * @returns Whether the stop is in progress but not yet in the status.
 */
export function useStopRequested(
  sessionId: string,
  status: SessionStatus,
  sandboxId: string | null | undefined,
): boolean {
  const requests = useMutationState({
    filters: { mutationKey: stopSessionKey(sessionId, sandboxId) },
    select: (mutation) => mutation.state.status,
  });
  const latest = requests.at(-1);
  return (
    (latest === 'pending' || latest === 'success') &&
    status !== 'stopping' &&
    !isTerminalSessionStatus(status)
  );
}

/**
 * Mutation deleting a terminal session and its workspace. When the deleted
 * session is the open page, goes back to the home page.
 *
 * @param sessionId - Session to delete.
 * @returns The mutation.
 */
export function useDeleteSession(sessionId: string) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return useMutation({
    mutationFn: () => deleteSession(sessionId),
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: sessionKeys.session(sessionId) });
      await queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
      if (pathname === `/sessions/${sessionId}`) await navigate({ to: '/' });
    },
  });
}

/**
 * Whether this session's title is editable with the caller's current access.
 *
 * @param session - The current summary or detail.
 * @returns True for a session whose title the caller may manage.
 */
export function useCanRenameSession(session: SessionSummary | undefined): boolean {
  const fallback = useProjectAccess(
    session?.canWrite === undefined ? session?.projectId : undefined,
  );
  return (
    session !== undefined &&
    session.role !== 'orchestrator' &&
    sessionAccess(session, fallback)('session.manage') === null
  );
}

/**
 * ID of the title control the command palette invokes on the current session page.
 *
 * @param sessionId - Session whose title is being edited.
 * @returns ID of the tab or phone header control.
 */
export function sessionRenameTriggerId(sessionId: string): string {
  return `rename-session-${sessionId}`;
}

/**
 * Shared inline title editor for the sidebar and session header.
 *
 * @param session - Session being displayed, if loaded.
 * @param returnTarget - Focus target after Enter or Escape.
 * @returns Current title, editor props, availability, and save error.
 */
export function useSessionTitleEditor(
  session: SessionSummary | undefined,
  returnTarget: () => HTMLElement | null,
) {
  const permitted = useCanRenameSession(session);
  const cache = useQueryClient();
  const hub = useProjectStreamHub();
  const key = sessionKeys.rename(session?.id);
  const [draft, setDraft] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  const original = useRef('');
  const pending = useMutationState({
    filters: { mutationKey: key, exact: true, status: 'pending' },
    select: (entry) => entry.state.variables as string,
  }).at(-1);
  const title = pending ?? (session === undefined ? '' : sessionDisplayTitle(session));
  const rename = useMutation({
    mutationKey: key,
    mutationFn: (title: string) => {
      if (session === undefined) throw new Error('Session is unavailable.');
      return renameSession(session.id, title);
    },
    onMutate: async (title) => {
      if (session === undefined) return;
      const scope = sessionScope(session);
      const since = hub.mark();
      await Promise.all([
        cache.cancelQueries({ queryKey: sessionKeys.session(session.id), exact: true }),
        cache.cancelQueries({ queryKey: sessionKeys.sessions }),
        cache.cancelQueries({ queryKey: projectKeys.sessions(scope), exact: true }),
        cache.cancelQueries({ queryKey: projectKeys.archived(scope), exact: true }),
        cache.cancelQueries({ queryKey: ['sidebar-pins'] }),
      ]);
      writeSessionTitle(cache, session, { kind: 'preview', title });
      return since;
    },
    onSuccess: (detail, _title, since) => {
      if (session === undefined) return;
      writeSessionTitle(cache, session, { kind: 'saved', session: detail });
      const { sandbox: _sandbox, ...summary } = detail;
      hub.applySession(summary, since);
    },
    onError: () => {
      if (session !== undefined) writeSessionTitle(cache, session, { kind: 'rollback' });
    },
  });
  const editing = permitted && draft !== null;
  useEffect(() => {
    if (!editing) return;
    const frame = requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.select();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [editing]);

  const finish = (save: boolean, restoreFocus: boolean): void => {
    if (finished.current || draft === null) return;
    finished.current = true;
    setDraft(null);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) returnTarget()?.focus();
      });
    }
    const result = SessionTitleSchema.safeParse(draft);
    if (
      save &&
      permitted &&
      result.success &&
      result.data !== original.current &&
      result.data !== title &&
      cache.isMutating({ mutationKey: key, exact: true }) === 0
    ) {
      rename.mutate(result.data);
    }
  };

  return {
    title,
    allowed: permitted,
    pending: pending !== undefined,
    error: rename.error,
    begin: () => {
      if (!permitted || editing || cache.isMutating({ mutationKey: key, exact: true }) !== 0)
        return;
      finished.current = false;
      original.current = title;
      rename.reset();
      setDraft(title);
    },
    input: editing
      ? {
          ref: field,
          'aria-label': 'Rename session',
          maxLength: MAX_SESSION_TITLE_LENGTH,
          value: draft,
          onChange: (event: ChangeEvent<HTMLInputElement>) => {
            setDraft(event.currentTarget.value);
          },
          onBlur: () => {
            finish(true, false);
          },
          onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
            if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape'))
              return;
            event.preventDefault();
            event.stopPropagation();
            finish(event.key === 'Enter', true);
          },
        }
      : null,
  };
}
