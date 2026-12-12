import { sessionDisplayTitle } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import type { ChatToolCall } from '../../shell/extensions';
import { useProjectStream } from '../projects/use-project-stream';
import { sessionQuery } from '../session/queries';
import { orchestratorToolLabel, orchestratorToolOp, toolWorkerId } from './tool-labels';

/**
 * The collapsed line of an orchestrator tool call (`ChatBlock.useToolLabel`),
 * or null for any other call.
 *
 * @remarks
 * Called for every tool line of every chat. For a call that is not an
 * orchestrator tool it reads one cached query and follows no stream. The
 * name of the worker a call names comes from the project's stream, which
 * the orchestrator's chat holds.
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
  const stream = useProjectStream(workerId === null ? null : (session?.projectId ?? null));
  if (op === null) return null;
  const worker = stream?.data?.sessions.find((candidate) => candidate.id === workerId);
  return orchestratorToolLabel(op, call, worker === undefined ? null : sessionDisplayTitle(worker));
}
