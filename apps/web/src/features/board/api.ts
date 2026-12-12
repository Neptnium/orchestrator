import { BoardSchema, type Board } from '@app/protocol';
import { apiJson } from '../../lib/http';

/*
 * REST route of the board (docs/protocol.md "Board"). The board page builds
 * the board from the project stream (features/projects); this route is its
 * fallback while the stream cannot connect, and tells a missing project
 * (404) apart from a stream that is only down. The answer is validated with
 * the protocol schema.
 */

/**
 * `GET /api/projects/:id/board`: the project's four columns, built by the
 * server with `buildBoard`.
 *
 * @param projectId - Project id.
 * @returns The board.
 * @throws ApiRequestError when the request fails (404 for an unknown project).
 */
export function fetchBoard(projectId: string): Promise<Board> {
  return apiJson('GET', `/api/projects/${encodeURIComponent(projectId)}/board`, BoardSchema);
}
