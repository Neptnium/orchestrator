import { BoardPage } from './BoardPage';
import { boardRoute } from './routes';

/**
 * Page of `/projects/$projectId/board`, loaded on demand. Keys the page by
 * project, so switching projects starts from a fresh search and stage.
 *
 * @returns The page.
 */
export function BoardRouteView() {
  const { projectId } = boardRoute.useParams();
  return <BoardPage key={projectId} projectId={projectId} />;
}
