import type { ReviewRun } from '@app/protocol';
import { useEffect, useId, useRef, useState } from 'react';
import { useNow } from '../../../../lib/use-now';
import { Icon } from '../../../../ui/Icon';
import { Pill } from '../../../../ui/Pill';
import { InlineAlert, ReviewSection, RunStatus } from './ReviewParts';
import { ReviewRunDetails } from './ReviewRunDetails';
import { PHONE_HIT_AREA } from './ReviewComments';
import { runAgeLabel, runFacts } from './review-state';
import { reviewActionError, useArchiveReview } from './use-review-actions';

/** Props of {@link HistoryRow}. */
interface HistoryRowProps {
  /** Session whose reviews list the run. */
  sessionId: string;
  /** The run. */
  run: ReviewRun;
  /** Whether the worker session ended ("Send to agent" is then refused). */
  workerEnded: boolean;
  /** "Archive review" / "Restore", owned by the section (the row moves between lists). */
  archive: { busy: boolean; onPress: (archived: boolean) => void };
}

/**
 * One earlier run: a 40px disclosure row (chevron, state, trigger · commit ·
 * duration, age) that opens its details below.
 *
 * @param props - See {@link HistoryRowProps}.
 * @returns The list item.
 */
function HistoryRow({ sessionId, run, workerEnded, archive }: HistoryRowProps) {
  const [open, setOpen] = useState(false);
  const now = useNow();
  const detailsId = useId();
  const facts = runFacts(run, now);
  return (
    <li className="border-b border-line last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => {
          setOpen(!open);
        }}
        className="hov grid min-h-10 w-full grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-control border-0 bg-transparent px-1 py-2 text-left mobile:min-h-11"
      >
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} className="text-ink-3" />
        <span className="flex min-w-0 items-center gap-2">
          <RunStatus run={run} />{' '}
          <span className="clip text-meta text-ink-3">
            {facts.trigger} · <span className="mono">{facts.commit}</span> ·{' '}
            <span className="num">{facts.duration}</span>
          </span>
          {run.archivedAt !== null && <Pill className="flex-none">Archived</Pill>}
        </span>{' '}
        <span className="mono num text-meta whitespace-nowrap text-ink-3">
          {runAgeLabel(run, now)}
        </span>
      </button>
      <div id={detailsId} hidden={!open} className="pt-1 pr-1 pb-3.5 pl-7 mobile:pl-1">
        {open && (
          <ReviewRunDetails
            sessionId={sessionId}
            run={run}
            actions={{ deliver: { workerEnded }, archive }}
          />
        )}
      </div>
    </li>
  );
}

/** Props of {@link ReviewHistory}. */
export interface ReviewHistoryProps {
  /** Worker session. */
  sessionId: string;
  /** Earlier runs not archived, newest first. */
  history: readonly ReviewRun[];
  /** Archived runs, newest first. */
  archived: readonly ReviewRun[];
  /** Whether the worker session ended. */
  workerEnded: boolean;
}

/**
 * The "Review history" section: the runs before the latest one, newest
 * first, each opening to read it, and the archived runs on demand (to read
 * or bring back). It owns "Archive review" and "Restore": the run moves to
 * the other list at once, and when the server refuses it comes back, closed,
 * with the section saying why.
 *
 * @param props - See {@link ReviewHistoryProps}.
 * @returns The section.
 */
export function ReviewHistory({ sessionId, history, archived, workerEnded }: ReviewHistoryProps) {
  const [showArchived, setShowArchived] = useState(false);
  const archivedId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const archive = useArchiveReview(sessionId, (error, { archived: archiving }) => {
    const action = archiving ? 'archive' : 'restore';
    setFailure(`Could not ${action} the review. ${reviewActionError(error)}`);
  });
  const archiveOf = (run: ReviewRun): HistoryRowProps['archive'] => ({
    busy: archive.isPending && archive.variables.run.id === run.id,
    onPress: (archived) => {
      setFailure(null);
      refocus.current = true;
      archive.mutate({ run, archived });
    },
  });
  // A run archived or brought back leaves its list with the focused button:
  // focus goes to the archived reviews' toggle, or the section's heading.
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    (toggleRef.current ?? rootRef.current?.querySelector<HTMLElement>('h2 button'))?.focus();
  }, [archived.length]);
  return (
    <div ref={rootRef} className="contents">
      <ReviewSection title="Review history">
        <InlineAlert message={failure} className="pb-2" />
        {history.length === 0 ? (
          <p className="m-0 py-2 text-secondary text-ink-3">No earlier reviews.</p>
        ) : (
          <ul aria-label="Earlier reviews" className="m-0 flex list-none flex-col p-0">
            {history.map((run) => (
              <HistoryRow
                key={run.id}
                sessionId={sessionId}
                run={run}
                workerEnded={workerEnded}
                archive={archiveOf(run)}
              />
            ))}
          </ul>
        )}
        {archived.length > 0 && (
          <>
            <button
              ref={toggleRef}
              type="button"
              aria-expanded={showArchived}
              aria-controls={archivedId}
              onClick={() => {
                setShowArchived(!showArchived);
              }}
              className={`mt-1 inline-flex items-center gap-1.5 self-start rounded-control border-0 bg-transparent p-0 text-secondary text-ink-3 hover:text-ink-2 ${PHONE_HIT_AREA}`}
            >
              <Icon name="archive" size={14} />
              {showArchived
                ? 'Hide archived reviews'
                : `Show archived reviews (${String(archived.length)})`}
            </button>
            <ul
              id={archivedId}
              aria-label="Archived reviews"
              hidden={!showArchived}
              className="m-0 mt-1 list-none flex-col p-0 [&:not([hidden])]:flex"
            >
              {showArchived &&
                archived.map((run) => (
                  <HistoryRow
                    key={run.id}
                    sessionId={sessionId}
                    run={run}
                    workerEnded={workerEnded}
                    archive={archiveOf(run)}
                  />
                ))}
            </ul>
          </>
        )}
      </ReviewSection>
    </div>
  );
}
