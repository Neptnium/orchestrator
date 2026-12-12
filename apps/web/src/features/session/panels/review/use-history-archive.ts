import type { ReviewRun } from '@app/protocol';
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { RunDetailActions } from './ReviewRunDetails';
import { reviewActionError, useArchiveReview, usePendingArchives } from './use-review-actions';

/** What a history row's "Archive review" / "Restore" button needs. */
export type RowArchive = NonNullable<RunDetailActions['archive']>;

/** The history's "Archive review" and "Restore", see {@link useHistoryArchive}. */
export interface HistoryArchive {
  /** Why the last archive or restore failed, or null. */
  failure: string | null;
  /** The button state and action of one run's row. */
  archiveOf: (run: ReviewRun) => RowArchive;
}

/**
 * "Archive review" and "Restore" of the history rows, owned by a parent that
 * stays mounted while runs move: the run changes list at once, so the row
 * that asked unmounts, and restoring the only archived run makes it the
 * latest review and removes the whole history section until the server
 * answers. A failure is kept here ("Could not restore the review. ...") for
 * the history to show when the run comes back.
 *
 * Focus, lost with the row, goes to the archived reviews' toggle, else the
 * history's heading, else the summary's heading (`root` holds them).
 *
 * @param sessionId - Worker session.
 * @param root - Element holding the panel's sections.
 * @param layout - Changes whenever the runs move between the summary and the lists.
 * @returns The failure and the rows' actions.
 */
export function useHistoryArchive(
  sessionId: string,
  root: RefObject<HTMLElement | null>,
  layout: string,
): HistoryArchive {
  const [failure, setFailure] = useState<string | null>(null);
  const refocus = useRef(false);
  const pending = usePendingArchives(sessionId);
  const archive = useArchiveReview(sessionId, (error, { archived }) => {
    const action = archived ? 'archive' : 'restore';
    setFailure(`Could not ${action} the review. ${reviewActionError(error)}`);
  });
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const panel = root.current;
    const target =
      panel?.querySelector<HTMLElement>('[data-archived-toggle]') ??
      panel?.querySelector<HTMLElement>('section[aria-label="Review history"] h2 button') ??
      panel?.querySelector<HTMLElement>('section[aria-label="Review summary"] h2 button');
    target?.focus();
  }, [layout, root]);
  return {
    failure,
    archiveOf: (run) => ({
      // Pending wherever it was asked (the controls archive the latest run).
      busy: pending.has(run.id),
      onPress: (archived) => {
        if (pending.has(run.id)) return;
        setFailure(null);
        refocus.current = true;
        archive.mutate({ run, archived });
      },
    }),
  };
}
