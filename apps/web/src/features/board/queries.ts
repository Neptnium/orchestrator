import { queryOptions } from '@tanstack/react-query';
import { fetchBoard } from './api';

/** Query keys of the board feature. */
export const boardKeys = {
  board: (projectId: string) => ['board', projectId] as const,
};

/**
 * Query of a project's board over REST, used only while the project stream
 * has failed before its first snapshot (the stream keeps the board live
 * otherwise).
 *
 * @param projectId - Project id.
 * @returns Query options for `GET /api/projects/:id/board`.
 */
export function boardQuery(projectId: string) {
  return queryOptions({
    queryKey: boardKeys.board(projectId),
    queryFn: () => fetchBoard(projectId),
  });
}
