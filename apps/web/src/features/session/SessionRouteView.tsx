import { SessionPage } from './SessionPage';
import { sessionRoute } from './routes';

/**
 * Page of `/sessions/$sessionId`, loaded on demand (its own chunk: chat
 * blocks, composer). Keys the page by id so switching sessions starts a
 * fresh stream and timeline.
 *
 * @returns The page.
 */
export function SessionRouteView() {
  const { sessionId } = sessionRoute.useParams();
  return <SessionPage key={sessionId} sessionId={sessionId} />;
}
