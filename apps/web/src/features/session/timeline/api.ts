import { CommandAcceptedSchema, type CommandAccepted } from '@app/protocol';
import { apiJson } from '../../../lib/http';

/**
 * Queues a stop command for a running background task.
 *
 * @param sessionId - Session that owns the task.
 * @param taskId - Opaque runner task id.
 * @returns The accepted command id. The task ends when its event arrives.
 * @throws ApiRequestError with the server's reason when the request is rejected.
 */
export function stopTask(sessionId: string, taskId: string): Promise<CommandAccepted> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/stop`;
  return apiJson('POST', path, CommandAcceptedSchema);
}

/**
 * Path of the full output of a tool call whose output was truncated
 * (`GET /api/sessions/:id/events/:seq/output`, served from the blob store).
 *
 * @param sessionId - Session id.
 * @param resultSeq - Seq of the `tool.result` event.
 * @returns The path.
 */
export function toolOutputPath(sessionId: string, resultSeq: number): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/events/${String(resultSeq)}/output`;
}
