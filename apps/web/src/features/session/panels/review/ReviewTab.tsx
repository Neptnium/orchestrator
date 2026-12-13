import { useSessionAccess } from '../../../../lib/session-access';
import {
  isTerminalSessionStatus,
  type PullRequestDetail,
  type SessionDetail,
  type SessionReviews,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import type { SidePanelTabProps } from '../../../../shell/extensions';
import { errorMessage } from '../../../../lib/http';
import { sessionQuery } from '../../queries';
import { ReviewControls } from './ReviewControls';
import { ReviewHistory } from './ReviewHistory';
import { ReviewMessage } from './ReviewMessage';
import { ReviewSection } from './ReviewParts';
import { ReviewRunCard } from './ReviewRunCard';
import { ReviewRunDetails } from './ReviewRunDetails';
import { ReviewerSessionView } from './ReviewerSessionView';
import { reviewsUnavailable } from './api';
import { endedSessionRefresh, pullRequestQuery, sessionReviewsQuery } from './queries';
import { layoutRuns, reviewPullRequestOf } from './review-state';
import { useHistoryArchive } from './use-history-archive';
import { useReviewLive } from './use-review-live';

/** Props of {@link WorkerReviewView}. */
interface WorkerReviewViewProps {
  /** The worker session. */
  session: SessionDetail;
  /** Its reviews. */
  reviews: SessionReviews;
  /** Its pull request detail: undefined while loading, null when absent. */
  pullRequestDetail: PullRequestDetail | null | undefined;
}

/**
 * The Review panel of a worker session (V2WorkerReview.html): the review
 * controls and loop, the latest review open, then the earlier ones.
 *
 * @param props - See {@link WorkerReviewViewProps}.
 * @returns The sections.
 */
function WorkerReviewView({ session, reviews, pullRequestDetail }: WorkerReviewViewProps) {
  const pullRequest = reviewPullRequestOf(session.pullRequest, pullRequestDetail);
  const { latest, history, archived } = layoutRuns(reviews.runs);
  const canManage = useSessionAccess()('session.manage') === null;
  const workerEnded = isTerminalSessionStatus(session.status);
  const rootRef = useRef<HTMLDivElement>(null);
  // Owned here, not by the history: restoring the only archived run removes
  // the history section until the server answers.
  const archive = useHistoryArchive(
    session.id,
    rootRef,
    `${latest?.id ?? ''} ${String(history.length)} ${String(archived.length)}`,
  );
  return (
    <div ref={rootRef} className="flex flex-col gap-7 mobile:gap-5">
      {canManage && (
        <ReviewControls
          session={session}
          reviews={reviews}
          pullRequest={pullRequest}
          latest={latest}
        />
      )}
      <ReviewSection title="Review summary" gap="cards">
        {latest === null ? (
          <p className="m-0 py-2 text-secondary text-ink-3">
            {pullRequest === null
              ? 'No review yet. Reviews start once the agent opens a pull request.'
              : 'No review yet.'}
          </p>
        ) : (
          <ReviewRunCard key={latest.id} run={latest} defaultExpanded>
            <ReviewRunDetails
              sessionId={session.id}
              run={latest}
              actions={{ deliver: { workerEnded } }}
            />
          </ReviewRunCard>
        )}
      </ReviewSection>
      {(history.length > 0 || archived.length > 0) && (
        <ReviewHistory
          sessionId={session.id}
          history={history}
          archived={archived}
          workerEnded={workerEnded}
          archive={archive}
        />
      )}
    </div>
  );
}

/**
 * The Review tab of the session side panel: the review loop of a worker's
 * pull request with the built-in reviewer, or, for a reviewer session, the
 * runs it performs. Kept current by the session stream's `reviews` and
 * `pull-request` frames.
 *
 * @param props - The page's session.
 * @returns The panel's content.
 */
export function ReviewTab({ sessionId }: SidePanelTabProps) {
  useReviewLive(sessionId);
  const { data: session } = useQuery(sessionQuery(sessionId));
  // Frames sent while the panel was closed are not replayed: read again on
  // mount. Once the session ended no frame comes at all: poll.
  const refresh = endedSessionRefresh(
    session !== undefined && isTerminalSessionStatus(session.status),
  );
  const reviews = useQuery({
    ...sessionReviewsQuery(sessionId),
    refetchOnMount: 'always',
    ...refresh,
  });
  const worker = session?.role === 'worker';
  const pullRequest = useQuery({
    ...pullRequestQuery(sessionId, worker),
    refetchOnMount: 'always',
    ...refresh,
  });
  if (session !== undefined && session.role === 'orchestrator') {
    return (
      <ReviewMessage
        icon="review"
        title="No reviews here"
        description="Reviews belong to worker sessions with a pull request."
      />
    );
  }
  if (reviews.isError && reviewsUnavailable(reviews.error)) {
    return (
      <ReviewMessage
        icon="review"
        title="Reviews are not available"
        description="This server does not run built-in reviews yet."
      />
    );
  }
  if (reviews.isError) {
    return (
      <ReviewMessage
        alert
        icon="review"
        title="Could not load the reviews"
        description={errorMessage(reviews.error)}
        onRetry={() => {
          void reviews.refetch();
        }}
      />
    );
  }
  if (session === undefined || reviews.data === undefined) {
    return <ReviewMessage busy title="Loading reviews" />;
  }
  if (session.role === 'reviewer') {
    return <ReviewerSessionView sessionId={sessionId} reviews={reviews.data} />;
  }
  return (
    <WorkerReviewView
      session={session}
      reviews={reviews.data}
      pullRequestDetail={pullRequest.data}
    />
  );
}
