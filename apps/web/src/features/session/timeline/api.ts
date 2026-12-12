/*
 * Routes the timeline links to (docs/protocol.md, "REST API"). The stop
 * button of the background task strip waits for
 * `POST /api/sessions/:id/tasks/:taskId/stop`, still a planned route.
 */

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
