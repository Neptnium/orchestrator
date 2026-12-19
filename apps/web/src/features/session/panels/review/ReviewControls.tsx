import { AccountPicker } from '../../../agent-accounts/AccountPicker';
import {
  modelProvider,
  SESSION_AUTOMATION_INFO,
  reviewRunLabel,
  type ReviewRun,
  type SessionDetail,
  type SessionReviews,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { formatDuration } from '../../../../lib/format';
import { useNow } from '../../../../lib/use-now';
import { AgentBadge } from '../../../../ui/AgentBadge';
import { cx } from '../../../../ui/cx';
import { DropdownTrigger } from '../../../../ui/DropdownTrigger';
import { IconButton } from '../../../../ui/IconButton';
import { Menu } from '../../../../ui/Menu';
import { Spinner } from '../../../../ui/Spinner';
import { Toggle } from '../../../../ui/Toggle';
import { Tooltip } from '../../../../ui/Tooltip';
import { driversQuery } from '../../queries';
import { FieldButton, InlineAlert, ReviewSection, RunStatus } from './ReviewParts';
import { reviewErrorCode } from './api';
import {
  REVIEW_ERROR_MESSAGES,
  archivePermission,
  reviewLoopOf,
  reviewerAgentLabel,
  reviewerChoices,
  runDuration,
  shortCommit,
  triggerActionOf,
  type ReviewLoop,
  type ReviewPullRequest,
} from './review-state';
import { useReviewerChoice } from './reviewer-choice';
import {
  reviewActionError,
  useArchiveReview,
  useAutoReview,
  usePendingArchives,
  useCancelReview,
  useTriggerReview,
} from './use-review-actions';

/** A 48px row of the Review controls: label on the left, control on the right. */
const ROW = 'flex min-h-12 items-center gap-2 py-1';

/** Props of {@link ReviewerRow}. */
interface ReviewerRowProps {
  /** Worker session. */
  sessionId: string;
  /** The session's reviewer (`SessionReviews.reviewer`). */
  reviewer: SessionReviews['reviewer'];
}

/**
 * "Reviewer": the agent the next "Trigger review" or "Re-run review" uses,
 * the session's reviewer unless the user picks another model.
 *
 * @param props - See {@link ReviewerRowProps}.
 * @returns The row.
 */
function ReviewerRow({ sessionId, reviewer }: ReviewerRowProps) {
  const { data: drivers } = useQuery(driversQuery());
  const [key, choose] = useReviewerChoice(sessionId);
  const choices = reviewerChoices(reviewer, drivers);
  const chosen = choices.find((choice) => choice.key === key) ?? choices[0];
  const { unavailable } = choices[0];
  return (
    <>
      <div className={ROW}>
        <span className="text-ui text-ink">Reviewer</span>
        <Menu
          label="Reviewer"
          value={chosen.key}
          items={choices.map((choice) => ({
            value: choice.key,
            label: choice.label,
            description: choice.description,
            leading: <AgentBadge agent={choice.driver} decorative />,
          }))}
          onSelect={choose}
          placement="bottom-end"
          className="min-w-[260px]"
          renderTrigger={(trigger) => (
            <DropdownTrigger
              {...trigger}
              aria-label={`Reviewer: ${chosen.label}`}
              leading={<AgentBadge agent={chosen.driver} />}
              className="ml-auto max-w-[240px] mobile:h-10"
            >
              <span className="clip">{chosen.label}</span>
            </DropdownTrigger>
          )}
        />
      </div>
      {unavailable !== null && (
        <p className="m-0 pb-2 text-secondary text-ink-3">
          {unavailable.instead === null
            ? `${unavailable.driver} is not connected and no other default reviewer can run: connect it in Settings, Agent accounts, or pick another reviewer.`
            : `${unavailable.driver} is not connected, so the default reviewer is ${unavailable.instead}.`}
          {unavailable.reason !== null && ` ${unavailable.reason.replace(/\.$/, '')}.`}
        </p>
      )}
    </>
  );
}

/** Props of {@link AutoReviewRow}. */
interface AutoReviewRowProps {
  /** Worker session. */
  session: SessionDetail;
}

/**
 * "Auto review": the session toggle (`automation.autoReview`), with its
 * explanation behind the info button.
 *
 * @param props - See {@link AutoReviewRowProps}.
 * @returns The row and its error.
 */
function AutoReviewRow({ session }: AutoReviewRowProps) {
  const autoReview = useAutoReview(session.id);
  const info = SESSION_AUTOMATION_INFO.autoReview;
  return (
    <>
      <div className={cx(ROW, 'gap-1')}>
        <span className="text-ui text-ink">{info.label}</span>
        <Tooltip content={info.description}>
          {(tooltip) => (
            <IconButton
              {...tooltip}
              icon="info"
              label={`About ${info.label}`}
              size={24}
              iconSize={14}
              muted
              className="mobile:min-h-10 mobile:min-w-10"
            />
          )}
        </Tooltip>
        <Toggle
          touchTarget
          label={info.label}
          checked={session.automation.autoReview}
          aria-disabled={autoReview.isPending ? true : undefined}
          onCheckedChange={(checked) => {
            // Stays focusable while the change is on its way; a second press waits.
            if (!autoReview.isPending) autoReview.mutate(checked);
          }}
          className="ml-auto aria-disabled:opacity-50"
        />
      </div>
      <InlineAlert
        message={autoReview.isError ? reviewActionError(autoReview.error) : null}
        className="pb-2"
      />
    </>
  );
}

/**
 * What a screen reader is told when the loop changes: its state alone,
 * without the elapsed time that changes every second.
 *
 * @param loop - Where the loop stands.
 * @param requesting - True while a review request is on its way.
 * @returns The announcement.
 */
function loopAnnouncement(loop: ReviewLoop, requesting: boolean): string {
  if (requesting) return 'Requesting a review';
  switch (loop.kind) {
    case 'no_pull_request':
      return 'No pull request yet';
    case 'closed':
      return loop.state === 'merged' ? 'Pull request merged' : 'Pull request closed';
    case 'ready':
      return 'Ready to review';
    case 'run':
      return `Review ${reviewRunLabel(loop.run).label.toLowerCase()}`;
  }
}

/** Props of {@link LoopLine}. */
interface LoopLineProps {
  /** Where the loop stands. */
  loop: ReviewLoop;
  /** True while a review request is on its way. */
  requesting: boolean;
}

/**
 * The state of the review loop, under the "Trigger review" row: no pull request,
 * ready, or the run it is at (agent and elapsed time while it runs, the
 * commit once done, the reason of a cancelled or failed run).
 *
 * @param props - See {@link LoopLineProps}.
 * @returns The line, and a polite announcement of its state when it changes.
 */
function LoopLine({ loop, requesting }: LoopLineProps) {
  const now = useNow();
  const { data: drivers } = useQuery(driversQuery());
  let content;
  if (requesting) {
    content = (
      <span className="inline-flex items-center gap-1.5 text-ink-3">
        <Spinner tone="idle" size={12} />
        Requesting a review…
      </span>
    );
  } else if (loop.kind === 'no_pull_request') {
    content = <span className="text-ink-3">No pull request yet</span>;
  } else if (loop.kind === 'closed') {
    content = (
      <span className="text-ink-3">
        {loop.state === 'merged' ? 'Pull request merged' : 'Pull request closed'}
      </span>
    );
  } else if (loop.kind === 'ready') {
    content = (
      <span className="text-ink-3">
        {loop.draft ? 'Draft · ready to review' : 'Ready to review'}
        {loop.headCommit !== null && (
          <>
            {' '}
            <span className="mono">{shortCommit(loop.headCommit)}</span>
          </>
        )}
        {loop.reviewedBefore && ' · new commits since the last review'}
      </span>
    );
  } else {
    const { run } = loop;
    const running = run.status === 'requested' || run.status === 'running';
    content = (
      <>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          <RunStatus run={run} /> <span className="text-ink-3">·</span>{' '}
          {running ? (
            <span className="min-w-0 text-ink-3">
              {reviewerAgentLabel(run.agent, drivers).text} ·{' '}
              <span className="num">{formatDuration(runDuration(run, now))}</span>
            </span>
          ) : (
            <span className="mono text-ink-3">{shortCommit(run.headCommit)}</span>
          )}
        </span>{' '}
        {run.reason !== null && !running && (
          <span className="line-clamp-2 text-ink-3 [overflow-wrap:anywhere]">{run.reason}</span>
        )}
      </>
    );
  }
  return (
    <>
      <span data-review-loop className="-mt-2 flex min-w-0 flex-col gap-0.5 pb-1 text-secondary">
        {content}
      </span>
      <span aria-live="polite" className="v2-sr-only">
        {loopAnnouncement(loop, requesting)}
      </span>
    </>
  );
}

/** Props of {@link TriggerRow}. */
interface TriggerRowProps {
  /** Worker session. */
  sessionId: string;
  /** The pull request, or null. */
  pullRequest: ReviewPullRequest | null;
  /** Every run of the session. */
  runs: readonly ReviewRun[];
  /** The run of the "Review summary" card (archived by the row's button), or null. */
  latest: ReviewRun | null;
  /** The session's reviewer, for the chosen Reviewer entry. */
  reviewer: SessionReviews['reviewer'];
  accountId: string | undefined;
}

/**
 * "Trigger review": the loop's state, the button the protocol allows
 * ("Trigger review", "Re-run review", or "Cancel" while a run is in
 * progress; refused requests disabled with their reason), and "Archive
 * review" for the latest run.
 *
 * @param props - See {@link TriggerRowProps}.
 * @returns The row and its error.
 */
function TriggerRow({
  sessionId,
  pullRequest,
  runs,
  latest,
  reviewer,
  accountId,
}: TriggerRowProps) {
  const [agentKey] = useReviewerChoice(sessionId);
  const { data: drivers } = useQuery(driversQuery());
  const [rerunOffered, setRerunOffered] = useState(false);
  const trigger = useTriggerReview(sessionId);
  const cancel = useCancelReview(sessionId);
  const archive = useArchiveReview(sessionId);
  const pendingArchives = usePendingArchives(sessionId);
  // An archive or restore of the latest run asked anywhere is on its way.
  const archiveBusy = archive.isPending || (latest !== null && pendingArchives.has(latest.id));
  const loop = reviewLoopOf(pullRequest, runs);
  const action = triggerActionOf(pullRequest, runs, rerunOffered);
  const archivable = latest === null ? null : archivePermission(latest);
  const archiveRefusal =
    archivable === null
      ? 'No review to archive.'
      : archivable.allowed
        ? null
        : REVIEW_ERROR_MESSAGES[archivable.code];
  const failed = [trigger, cancel, archive].find((mutation) => mutation.isError);
  // The default reviewer cannot run when its driver is offline with no runnable fallback.
  const shown = reviewerChoices(reviewer, drivers);
  const picked = shown.find((entry) => entry.key === agentKey) ?? shown[0];
  const blocked =
    picked.unavailable !== null && picked.unavailable.instead === null
      ? picked.unavailable.driver
      : null;
  const request = (rerun: boolean): void => {
    const choice = reviewerChoices(reviewer, drivers).find((entry) => entry.key === agentKey);
    trigger.mutate(
      { rerun, agent: choice?.agent ?? null, ...(accountId === undefined ? {} : { accountId }) },
      {
        onSuccess: () => {
          setRerunOffered(false);
        },
        onError: (error) => {
          if (reviewErrorCode(error) === 'already_reviewed') setRerunOffered(true);
        },
      },
    );
  };
  return (
    <>
      <div className={ROW}>
        <span className="min-w-0 flex-1 text-ui text-ink">Trigger review</span>
        {action.kind === 'cancel' ? (
          <FieldButton
            icon="x"
            busy={cancel.isPending}
            onClick={() => {
              cancel.mutate(action.run);
            }}
          >
            Cancel
          </FieldButton>
        ) : (
          <FieldButton
            icon="cue"
            busy={trigger.isPending}
            disabledReason={
              action.refusal !== null
                ? REVIEW_ERROR_MESSAGES[action.refusal]
                : blocked !== null
                  ? `${blocked} is not connected. Pick another reviewer.`
                  : null
            }
            onClick={() => {
              request(action.rerun);
            }}
          >
            {action.rerun ? 'Re-run review' : 'Trigger review'}
          </FieldButton>
        )}
        <Tooltip content={archiveRefusal ?? 'Archive review'}>
          {(tooltip) => (
            <IconButton
              {...tooltip}
              icon="archive"
              label="Archive review"
              size={28}
              muted
              aria-disabled={archiveRefusal !== null || archiveBusy ? true : undefined}
              onClick={() => {
                if (latest === null || archiveRefusal !== null || archiveBusy) return;
                archive.mutate({ run: latest, archived: true });
              }}
              className="size-8! aria-disabled:cursor-default aria-disabled:text-ink-4 mobile:size-10!"
            />
          )}
        </Tooltip>
      </div>
      <LoopLine loop={loop} requesting={trigger.isPending} />
      <InlineAlert
        message={failed === undefined ? null : reviewActionError(failed.error)}
        className="pt-1"
      />
    </>
  );
}

/** Props of {@link ReviewControls}. */
export interface ReviewControlsProps {
  /** Worker session. */
  session: SessionDetail;
  /** Its reviews. */
  reviews: SessionReviews;
  /** Its pull request, or null. */
  pullRequest: ReviewPullRequest | null;
  /** The run of the "Review summary" card, or null. */
  latest: ReviewRun | null;
}

/**
 * The "Review controls" section of V2WorkerReview.html: Reviewer, Auto
 * review, and the review loop's row.
 *
 * @param props - See {@link ReviewControlsProps}.
 * @returns The section.
 */
export function ReviewControls({ session, reviews, pullRequest, latest }: ReviewControlsProps) {
  const { data: drivers } = useQuery(driversQuery());
  const [key] = useReviewerChoice(session.id);
  const choices = reviewerChoices(reviews.reviewer, drivers);
  const reviewer = choices.find((choice) => choice.key === key) ?? choices[0];
  const [account, setAccount] = useState<{
    driver: typeof reviewer.driver;
    provider: ReturnType<typeof modelProvider>;
    id: string | undefined;
  }>();
  const reviewerModel = reviewer.agent?.model ?? reviews.reviewer.model;
  const provider = modelProvider(reviewerModel);
  const accountId =
    account?.driver === reviewer.driver && account.provider === provider ? account.id : undefined;
  return (
    <ReviewSection title="Review controls">
      <ReviewerRow sessionId={session.id} reviewer={reviews.reviewer} />
      <AccountPicker
        driver={reviewer.driver}
        model={reviewerModel}
        organizationId={session.accountOrganizationId}
        value={accountId}
        label="Reviewer account"
        onChange={(id) => {
          setAccount({ driver: reviewer.driver, provider, id });
        }}
      />
      <AutoReviewRow session={session} />
      <TriggerRow
        sessionId={session.id}
        pullRequest={pullRequest}
        runs={reviews.runs}
        latest={latest}
        reviewer={reviews.reviewer}
        accountId={accountId}
      />
    </ReviewSection>
  );
}
