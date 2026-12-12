import type { ReviewRun } from '@app/protocol';
import { useId, useState } from 'react';
import { useNow } from '../../../../lib/use-now';
import { Icon } from '../../../../ui/Icon';
import { Pill } from '../../../../ui/Pill';
import { InlineAlert, ReviewSection, RunStatus } from './ReviewParts';
import { ReviewRunDetails } from './ReviewRunDetails';
import { PHONE_HIT_AREA } from './ReviewComments';
import { runAgeLabel, runFacts } from './review-state';
import type { HistoryArchive, RowArchive } from './use-history-archive';

/** Props of {@link HistoryRow}. */
interface HistoryRowProps {
  /** Session whose reviews list the run. */
  sessionId: string;
  /** The run. */
  run: ReviewRun;
  /** Whether the worker session ended ("Send to agent" is then refused). */
  workerEnded: boolean;
  /** "Archive review" / "Restore", owned by the panel (the row moves between lists). */
  archive: RowArchive;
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
  /** "Archive review" and "Restore", owned by the panel (see {@link useHistoryArchive}). */
  archive: HistoryArchive;
}

/**
 * The "Review history" section: the runs before the latest one, newest
 * first, each opening to read it, and the archived runs on demand (to read
 * or bring back). "Archive review" and "Restore" move a run to the other
 * list at once; when the server refuses it comes back, closed, and the
 * section says why (the panel keeps that message while the section is gone).
 *
 * @param props - See {@link ReviewHistoryProps}.
 * @returns The section.
 */
export function ReviewHistory({
  sessionId,
  history,
  archived,
  workerEnded,
  archive,
}: ReviewHistoryProps) {
  const [showArchived, setShowArchived] = useState(false);
  const archivedId = useId();
  return (
    <ReviewSection title="Review history">
      <InlineAlert message={archive.failure} className="pb-2" />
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
              archive={archive.archiveOf(run)}
            />
          ))}
        </ul>
      )}
      {archived.length > 0 && (
        <>
          <button
            data-archived-toggle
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
                  archive={archive.archiveOf(run)}
                />
              ))}
          </ul>
        </>
      )}
    </ReviewSection>
  );
}
