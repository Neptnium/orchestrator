import { sessionDisplayTitle } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import type { ChatToolCall } from '../../shell/extensions';
import { scopeSessionsQuery } from '../projects/queries';
import { sessionQuery } from '../session/queries';
import { orchestratorToolLabel, orchestratorToolOp, toolWorkerId } from './tool-labels';

/**
 * The collapsed line of an orchestrator tool call (`ChatBlock.useToolLabel`),
 * or null for any other call.
 *
 * @remarks
 * Called for every tool line of every chat. For a call that is not an
 * orchestrator tool it reads one cached query. Worker names come from the
 * sidebar's polled project list.
 *
 * @param sessionId - Session of the call.
 * @param call - The call.
 * @returns The label, or null.
 */
export function useOrchestratorToolLabel(sessionId: string, call: ChatToolCall): string | null {
  const op = orchestratorToolOp(call);
  const workerId = op === null ? null : toolWorkerId(call.input);
  // Never fetched here: the session page loaded it.
  const { data: session } = useQuery({ ...sessionQuery(sessionId), enabled: false });
  const projectId = session?.projectId ?? null;
  const { data: workers } = useQuery({
    ...scopeSessionsQuery(projectId ?? 'none'),
    enabled: workerId !== null && projectId !== null,
  });
  if (op === null) return null;
  const worker = workers?.find((candidate) => candidate.id === workerId);
  return orchestratorToolLabel(op, call, worker === undefined ? null : sessionDisplayTitle(worker));
}
