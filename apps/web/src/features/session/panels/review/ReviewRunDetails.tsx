import type { ReviewRun } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useNow } from '../../../../lib/use-now';
import { driversQuery } from '../../queries';
import { FieldButton, InlineAlert } from './ReviewParts';
import { ReviewComments } from './ReviewComments';
import { ReviewMarkdown } from './ReviewMarkdown';
import {
  REVIEW_ERROR_MESSAGES,
  archivePermission,
  cancelPermission,
  commentCount,
  deliverPermission,
  deliveryLine,
  reviewerAgentLabel,
  runFacts,
} from './review-state';
import {
  PENDING_COMMAND_ID,
  reviewActionError,
  useArchiveReview,
  useCancelReview,
  useDeliverReview,
} from './use-review-actions';
import { useOpenInFiles } from './use-open-in-files';

/** Which actions a run's details offer, by where they are shown. */
export interface RunDetailActions {
  /** "Send to agent" for comments not sent yet, with whether the worker session ended. */
  deliver?: { workerEnded: boolean };
  /** "Archive review" / "Restore" (history and archived runs; the latest is archived from the controls). */
  archive?: boolean;
  /** "Cancel review" while the run is not final (reviewer sessions; workers cancel from the controls). */
  cancel?: boolean;
}

/** Props of {@link ReviewRunDetails}. */
export interface ReviewRunDetailsProps {
  /** Session of the page: its reviews list the run (that cache changes), its workspace holds the files. */
  sessionId: string;
  /** The run. */
  run: ReviewRun;
  /** Actions to offer. */
  actions?: RunDetailActions;
  /**
   * Called when "Archive review" or "Restore" is pressed: the run is about to
   * leave its list, so the list can move focus somewhere that stays.
   */
  onMove?: () => void;
}

/**
 * What a review run says, under its card or history row: who reviewed and
 * how (agent, trigger, commit, duration), why it stopped, the summary, the
 * delivery line or "Send to agent", the comments by file, and its actions.
 *
 * @param props - See {@link ReviewRunDetailsProps}.
 * @returns The details.
 */
export function ReviewRunDetails({ sessionId, run, actions = {}, onMove }: ReviewRunDetailsProps) {
  const now = useNow();
  const { data: drivers } = useQuery(driversQuery());
  const openInFiles = useOpenInFiles(sessionId);
  const deliver = useDeliverReview(sessionId);
  const archive = useArchiveReview(sessionId);
  const cancel = useCancelReview(sessionId);
  const facts = runFacts(run, now);
  const agent = reviewerAgentLabel(run.agent, drivers);
  const sending = run.delivery?.commandId === PENDING_COMMAND_ID;
  const delivery = sending
    ? `${commentCount(run.comments.length)}, sending to the agent…`
    : deliveryLine(run);
  const canDeliver =
    actions.deliver === undefined ? null : deliverPermission(run, actions.deliver.workerEnded);
  // The button stays (busy) while the request is on its way, so focus stays on it.
  const offerDelivery =
    canDeliver !== null &&
    run.status === 'completed' &&
    run.comments.length > 0 &&
    (deliver.isPending || (!sending && run.delivery === null));
  const lineRef = useRef<HTMLParagraphElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  // Set when the focused button sends the comments; once it is gone, focus
  // (lost with it) moves to the line saying they were sent.
  const focusLine = useRef(false);
  useEffect(() => {
    if (!focusLine.current || offerDelivery) return;
    focusLine.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) lineRef.current?.focus();
  }, [offerDelivery]);
  const archivable = archivePermission(run);
  const cancellable = cancelPermission(run);
  const error = [deliver, archive, cancel].find((mutation) => mutation.isError)?.error;
  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      <p className="m-0 text-meta text-ink-3 [overflow-wrap:anywhere]">
        {agent.driver} · {agent.text} · {facts.trigger} ·{' '}
        <span className="mono">{facts.commit}</span> · <span className="num">{facts.duration}</span>
      </p>
      {run.reason !== null && (
        <p className="m-0 text-secondary text-ink-2 [overflow-wrap:anywhere]">{run.reason}</p>
      )}
      {run.summary !== null && run.summary.trim() !== '' && (
        <ReviewMarkdown text={run.summary} className="text-ink" />
      )}
      {delivery !== null && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p ref={lineRef} tabIndex={-1} className="m-0 text-secondary text-ink-2">
            {delivery}
          </p>
          {offerDelivery && (
            <FieldButton
              ref={sendRef}
              icon="message"
              busy={deliver.isPending}
              disabledReason={canDeliver.allowed ? null : REVIEW_ERROR_MESSAGES[canDeliver.code]}
              onClick={() => {
                focusLine.current = document.activeElement === sendRef.current;
                deliver.mutate(run, {
                  onError: () => {
                    focusLine.current = false;
                  },
                });
              }}
              className="ml-auto"
            >
              Send to agent
            </FieldButton>
          )}
        </div>
      )}
      <ReviewComments comments={run.comments} onOpenFile={openInFiles} />
      {(actions.archive === true || (actions.cancel === true && cancellable.allowed)) && (
        <div className="flex items-center gap-2">
          {actions.cancel === true && cancellable.allowed && (
            <FieldButton
              icon="x"
              busy={cancel.isPending}
              onClick={() => {
                cancel.mutate(run);
              }}
            >
              Cancel review
            </FieldButton>
          )}
          {actions.archive === true && (
            <FieldButton
              icon={run.archivedAt === null ? 'archive' : 'undo'}
              busy={archive.isPending}
              disabledReason={archivable.allowed ? null : REVIEW_ERROR_MESSAGES[archivable.code]}
              onClick={() => {
                archive.mutate({ run, archived: run.archivedAt === null });
                onMove?.();
              }}
            >
              {run.archivedAt === null ? 'Archive review' : 'Restore'}
            </FieldButton>
          )}
        </div>
      )}
      <InlineAlert message={error === undefined ? null : reviewActionError(error)} />
    </div>
  );
}
