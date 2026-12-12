import { useQuery } from '@tanstack/react-query';
import type { SidePanelTabBadge } from '../../../../shell/extensions';
import { sessionQuery } from '../../queries';
import { sessionReviewsQuery } from './queries';
import { layoutRuns } from './review-state';
import { useReviewLive } from './use-review-live';

/**
 * Badge of the Review switch in the top bar: the comments of the latest
 * review that wait for "Send to agent" (the one thing the panel asks the
 * user to do), kept current by the stream like the panel. Only asked for
 * when the session has a pull request, so other sessions send no request.
 *
 * @param sessionId - Session of the page.
 * @returns The badge ("Review, 3 to send"), or null.
 */
export function useReviewBadge(sessionId: string): SidePanelTabBadge | null {
  useReviewLive(sessionId);
  const { data: session } = useQuery(sessionQuery(sessionId));
  const { data } = useQuery({
    ...sessionReviewsQuery(sessionId),
    enabled: session?.role === 'worker' && session.pullRequest !== null,
  });
  if (data === undefined) return null;
  const { latest } = layoutRuns(data.runs);
  if (latest?.status !== 'completed' || latest.comments.length === 0 || latest.delivery !== null) {
    return null;
  }
  return { count: latest.comments.length, description: 'to send' };
}
