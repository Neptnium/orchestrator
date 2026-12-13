import { isTerminalSessionStatus, type SessionStatus } from '@app/protocol';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { deleteSession, stopSession } from './api';
import { sessionKeys } from './queries';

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
