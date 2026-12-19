import {
  AgentRecoverySchema,
  CommandAcceptedSchema,
  isAgentAuthError,
  type SessionEvent,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiJson } from '../../../lib/http';

const RECOVERY_POLL_MS = 2500;
const MAX_COLLABORATOR_POLL_MS = 30_000;

/**
 * Finds the most recent turn when it failed with a structured sign-in error.
 * @param events - Ordered session events.
 * @returns The failed turn id, or null when the latest completed turn has no auth failure.
 */
export function failedAuthTurn(events: readonly SessionEvent[]): string | null {
  const completed = events.findLast((event) => event.type === 'turn.completed');
  if (completed?.payload.stopReason !== 'error') return null;
  const { turnId } = completed.payload;
  const started = events.findLast(
    (event) => event.type === 'turn.started' && event.payload.turnId === turnId,
  );
  if (started === undefined) return null;
  return events.some(
    (event) =>
      event.seq > started.seq &&
      event.seq < completed.seq &&
      event.type === 'agent.error' &&
      event.payload.turnId === turnId &&
      isAgentAuthError(event.payload.code ?? null),
  )
    ? turnId
    : null;
}

/**
 * Polls account recovery and submits the server-deduplicated retry.
 * @param sessionId - Session containing the failed turn.
 * @param turnId - Failed turn.
 * @returns Recovery status and retry mutation.
 */
export function useAgentRecovery(sessionId: string, turnId: string) {
  const client = useQueryClient();
  const key = ['agentRecovery', sessionId, turnId] as const;
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/agent-recovery/${encodeURIComponent(turnId)}`;
  const status = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiJson('GET', path, AgentRecoverySchema, undefined, signal),
    refetchInterval: ({ state }) => {
      if (state.data === null || state.data?.retryCommandId) return false;
      if (state.data?.signIn !== null) return RECOVERY_POLL_MS;
      const polls = Math.max(0, state.dataUpdateCount - 1);
      return Math.min(RECOVERY_POLL_MS * 2 ** polls, MAX_COLLABORATOR_POLL_MS);
    },
    refetchIntervalInBackground: false,
  });
  const retry = useMutation({
    mutationFn: () => apiJson('POST', path, CommandAcceptedSchema),
    onSuccess: ({ commandId }) => {
      client.setQueryData(key, (current: typeof status.data) =>
        current == null ? current : { ...current, retryCommandId: commandId },
      );
      void client.invalidateQueries({ queryKey: key });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: key });
    },
  });
  return { status, retry };
}
