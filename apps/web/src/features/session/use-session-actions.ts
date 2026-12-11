import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { deleteSession, stopSession } from './api';
import { sessionKeys } from './queries';

/**
 * Mutation stopping a session: the agent stops and the sandbox is removed;
 * the workspace stays until the session is deleted. The returned snapshot
 * (`stopping`) replaces the cached session.
 *
 * @param sessionId - Session to stop.
 * @returns The mutation.
 */
export function useStopSession(sessionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => stopSession(sessionId),
    onSuccess: (detail) => {
      queryClient.setQueryData(sessionKeys.session(sessionId), detail);
      void queryClient.invalidateQueries({ queryKey: sessionKeys.sessions });
    },
  });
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
