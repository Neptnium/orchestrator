import type { ReviewRun } from '@app/protocol';
import { useId, useState, type ReactNode } from 'react';
import { useNow } from '../../../../lib/use-now';
import { IconButton } from '../../../../ui/IconButton';
import { RunStatus } from './ReviewParts';
import { runAgeLabel } from './review-state';

/** Props of {@link ReviewRunCard}. */
export interface ReviewRunCardProps {
  /** The run. */
  run: ReviewRun;
  /** Whether the details start open. */
  defaultExpanded?: boolean;
  /** The details, rendered while open. */
  children: ReactNode;
}

/**
 * Review summary card of the mockups (V2WorkerReview.html, V2Panels.html
 * "Review summary cards"): a surface card with a disclosure chevron, the
 * pull request's title, "#95 · 12m ago" and the run's state on the right;
 * open, its details under a hairline.
 *
 * @param props - See {@link ReviewRunCardProps}.
 * @returns The card.
 */
export function ReviewRunCard({ run, defaultExpanded = false, children }: ReviewRunCardProps) {
  const [open, setOpen] = useState(defaultExpanded);
  const now = useNow(60_000);
  const detailsId = useId();
  const title =
    run.pullRequestTitle.trim() === ''
      ? `Pull request #${String(run.pullRequestNumber)}`
      : run.pullRequestTitle;
  return (
    <article
      aria-label={`Review of ${title}`}
      className="overflow-hidden rounded-card border border-line bg-surface mobile:bg-surface-2"
    >
      <div className="grid grid-cols-[24px_minmax(0,1fr)] gap-x-2 gap-y-1.5 py-3 pr-3.5 pl-2 mobile:grid-cols-[40px_minmax(0,1fr)]">
        <IconButton
          icon={open ? 'chevron-down' : 'chevron-right'}
          label="Show review details"
          size={24}
          iconSize={14}
          muted
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => {
            setOpen(!open);
          }}
          className="mobile:min-h-10 mobile:min-w-10"
        />
        <span className="pt-0.5 text-ui font-semibold text-ink [overflow-wrap:anywhere]">
          {title}
        </span>
        <span />
        <div className="flex min-w-0 items-center gap-2">
          <span className="mono num clip text-meta text-ink-3">
            #{run.pullRequestNumber} · {runAgeLabel(run, now)}
          </span>{' '}
          <RunStatus run={run} className="ml-auto" />
        </div>
      </div>
      <div
        id={detailsId}
        hidden={!open}
        className="border-t border-line pt-3 pr-3.5 pb-3.5 pl-10 mobile:pl-3.5"
      >
        {open && children}
      </div>
    </article>
  );
}
