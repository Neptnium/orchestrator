import { sessionDisplayTitle, type SessionReviews } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AgentBadge } from '../../../../ui/AgentBadge';
import { Icon } from '../../../../ui/Icon';
import { sessionQuery } from '../../queries';
import { ReviewSection } from './ReviewParts';
import { ReviewRunCard } from './ReviewRunCard';
import { ReviewRunDetails } from './ReviewRunDetails';
import { newestFirst } from './review-state';

/** Props of {@link WorkerLink}. */
interface WorkerLinkProps {
  /** Worker session whose pull request is reviewed. */
  workerId: string;
  /** Pull request number, from the newest run. */
  pullRequestNumber: number;
}

/**
 * A row leading to the worker session: its agent, title and pull request.
 * The title falls back to "Worker session" when the session cannot be read.
 *
 * @param props - See {@link WorkerLinkProps}.
 * @returns The link.
 */
function WorkerLink({ workerId, pullRequestNumber }: WorkerLinkProps) {
  const { data: worker } = useQuery({ ...sessionQuery(workerId), retry: false });
  return (
    <Link
      to="/sessions/$sessionId"
      params={{ sessionId: workerId }}
      className="hov flex min-h-11 min-w-0 items-center gap-2.5 rounded-control px-1 text-ui text-ink no-underline"
    >
      {worker !== undefined && <AgentBadge agent={worker.driver} decorative />}
      <span className="clip min-w-0 flex-1">
        {worker === undefined ? 'Worker session' : sessionDisplayTitle(worker)}
      </span>
      <span className="mono num flex-none text-meta text-ink-3">PR #{pullRequestNumber}</span>
      <Icon name="chevron-right" size={14} className="flex-none text-ink-3" />
    </Link>
  );
}

/** Props of {@link ReviewerSessionView}. */
export interface ReviewerSessionViewProps {
  /** The reviewer session. */
  sessionId: string;
  /** The runs it performs. */
  reviews: SessionReviews;
}

/**
 * The Review panel of a reviewer session: the worker session it reviews
 * for, then the runs it performs, newest first and the newest open, with
 * "Cancel review" while one is in progress.
 *
 * @param props - See {@link ReviewerSessionViewProps}.
 * @returns The sections.
 */
export function ReviewerSessionView({ sessionId, reviews }: ReviewerSessionViewProps) {
  const runs = newestFirst(reviews.runs);
  const newest = runs[0];
  return (
    <div className="flex flex-col gap-7 mobile:gap-5">
      <ReviewSection title="Reviewing for">
        {newest === undefined ? (
          <p className="m-0 py-2 text-secondary text-ink-3">
            This reviewer session has no review run yet.
          </p>
        ) : (
          <WorkerLink workerId={newest.sessionId} pullRequestNumber={newest.pullRequestNumber} />
        )}
      </ReviewSection>
      {newest !== undefined && (
        <ReviewSection title="Review runs" gap="cards">
          {runs.map((run, index) => (
            <ReviewRunCard key={run.id} run={run} defaultExpanded={index === 0}>
              <ReviewRunDetails sessionId={sessionId} run={run} actions={{ cancel: true }} />
            </ReviewRunCard>
          ))}
        </ReviewSection>
      )}
    </div>
  );
}
