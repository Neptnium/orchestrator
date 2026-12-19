import type { ReviewAnchor, ReviewThread } from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { Fragment, useMemo, useState } from 'react';
import { Button } from '../../../../ui/Button';
import { HighlightedCode } from '../../code/HighlightedCode';
import { fileLanguage } from '../../code/languages';
import { createReviewThread } from './api';
import { diffLines, diffSelection, diffSides, locateReviewAnchor } from './diff-lines';
import {
  OutdatedReviewThreads,
  ReviewCommentForm,
  ReviewThreadCard,
  type ReviewDiscussionControls,
} from './ReviewThreadCard';

const diffSide = ['old', 'new'] as const;
const ROW_BATCH_SIZE = 250;
type Side = (typeof diffSide)[number];
type Selection = { side: Side; first: number; last: number };
type Positioned = {
  thread: ReviewThread;
  position: NonNullable<ReturnType<typeof locateReviewAnchor>>;
};

/**
 * Displays one patch with line selection, attached discussions and unmatched threads.
 * @param props - Unified text, patch identity, discussions and actions.
 * @returns The interactive unified diff.
 */
export function DiffReviewPatch({
  patch,
  version,
  threads,
  controls,
  stale,
}: {
  patch: string;
  version: Omit<ReviewAnchor, 'side' | 'start' | 'end' | 'quote'>;
  threads: ReviewThread[];
  controls: ReviewDiscussionControls;
  stale: boolean;
}) {
  const rows = useMemo(() => diffLines(patch), [patch]);
  const hasHunks = rows.some((row) => row.hunk >= 0);
  const sides = useMemo(() => diffSides(rows), [rows]);
  const [selected, setSelected] = useState<Selection>();
  const [visibleRows, setVisibleRows] = useState(ROW_BATCH_SIZE);
  const [composing, setComposing] = useState(false);
  const selectedLines =
    selected === undefined
      ? null
      : diffSelection(sides[selected.side], selected.first, selected.last);
  const anchor =
    selected !== undefined && selectedLines !== null
      ? {
          ...version,
          side: selected.side,
          start: selectedLines.start,
          end: selectedLines.end,
          quote: selectedLines.quote,
        }
      : null;

  const create = useMutation({
    mutationFn: ({ selection, body }: { selection: ReviewAnchor; body: string }) =>
      createReviewThread(controls.sessionId, selection, body),
    onSuccess: () => {
      setComposing(false);
      setSelected(undefined);
      controls.onChanged();
    },
  });
  const located = useMemo(() => {
    const inline = new Map<number, Positioned[]>();
    const outdated: ReviewThread[] = [];
    for (const thread of threads) {
      const position = locateReviewAnchor(sides, thread.anchor, version.identity);
      if (position === null) outdated.push(thread);
      else {
        const atRow = inline.get(position.row);
        if (atRow === undefined) inline.set(position.row, [{ thread, position }]);
        else atRow.push({ thread, position });
      }
    }
    return { inline, outdated };
  }, [sides, threads, version.identity]);
  const belowVisibleLines = [...located.inline].flatMap(([row, atRow]) =>
    row >= visibleRows ? atRow : [],
  );
  const language =
    patch.length < 32_000 && rows.length < 600
      ? fileLanguage(version.path.split('/').at(-1) ?? version.path)
      : null;

  return (
    <div>
      {belowVisibleLines.length > 0 && (
        <section
          className="border-b border-line px-2 py-2"
          aria-label="Threads below visible lines"
        >
          <h3 className="m-0 text-ui font-medium text-ink">Threads below visible lines</h3>
          {belowVisibleLines.map(({ thread, position }) => (
            <ReviewThreadCard
              key={thread.id}
              thread={thread}
              position={position}
              controls={controls}
            />
          ))}
        </section>
      )}
      {selected !== undefined && anchor === null && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-line px-2 text-secondary text-ink-3"
        >
          Select a shorter range on the same side of one hunk.
          <Button
            touchTarget
            onClick={() => {
              setSelected(undefined);
            }}
          >
            Clear selection
          </Button>
        </div>
      )}
      <div
        role="region"
        tabIndex={0}
        aria-label={`Unified diff for ${version.path}`}
        // A size container: notes and forms between lines take its visible width (`cqw`).
        className="@container max-w-full min-w-0 overflow-x-auto bg-panel text-[12px] leading-5"
      >
        {/* As wide as the longest line, so every row's colour spans the scrolled width. */}
        <div className="w-max min-w-full">
          {!hasHunks && (
            <p role="status" className="sticky left-0 m-0 w-[100cqw] px-2 py-2 text-ink-3">
              No line changes.
            </p>
          )}
          {rows.slice(0, visibleRows).map((line, index) => (
            <Fragment key={index}>
              {/* Git's header lines (diff --git, index, ---, +++) come before the first hunk:
                the file row above already names the file. */}
              {line.hunk >= 0 && (
                <div
                  className={[
                    'mono flex min-h-5 whitespace-pre',
                    line.marker === '+'
                      ? 'bg-green/10 text-green'
                      : line.marker === '-'
                        ? 'bg-red/10 text-red'
                        : 'text-ink-3',
                  ].join(' ')}
                >
                  {diffSide.map((side) => {
                    const number = line[side];
                    const highlighted =
                      anchor?.side === side &&
                      number !== null &&
                      number >= anchor.start &&
                      number <= anchor.end;
                    return number === null ? (
                      <span key={side} aria-hidden="true" className="w-10 shrink-0" />
                    ) : (
                      <button
                        key={side}
                        type="button"
                        className={`hov w-10 shrink-0 border-r border-line text-center text-ink-3 mobile:min-h-10 ${highlighted ? 'bg-blue/20 text-ink' : ''}`}
                        aria-label={`Select ${side} line ${number}`}
                        aria-pressed={highlighted}
                        disabled={stale || composing || controls.viewerId === undefined}
                        onClick={() => {
                          setSelected((previous) => ({
                            side,
                            first: previous?.side === side ? previous.first : number,
                            last: number,
                          }));
                        }}
                      >
                        {number}
                      </button>
                    );
                  })}
                  <span className="shrink-0 px-2 mobile:self-center">
                    {line.marker !== '' && (
                      <span aria-hidden="true" className="mr-2 select-none">
                        {line.marker}
                      </span>
                    )}
                    {line.marker === '' || language === null ? (
                      <code>{line.text}</code>
                    ) : (
                      <HighlightedCode text={line.text} language={language} />
                    )}
                  </span>
                </div>
              )}
              {anchor !== null && selectedLines?.row === index && (
                <div className="sticky left-0 w-[100cqw] min-w-0 border-y border-line bg-surface px-2 py-1">
                  {composing ? (
                    <ReviewCommentForm
                      label="Review comment"
                      action="Start thread"
                      pending={create.isPending}
                      error={create.error}
                      onSubmit={(body) => {
                        create.mutate({ selection: anchor, body });
                      }}
                      onCancel={() => {
                        create.reset();
                        setComposing(false);
                      }}
                    />
                  ) : (
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        touchTarget
                        disabled={stale}
                        onClick={() => {
                          setComposing(true);
                        }}
                      >
                        Start thread
                      </Button>
                      {controls.canSend && (
                        <Button
                          touchTarget
                          disabled={stale}
                          onClick={() => {
                            controls.onSend({ anchor });
                          }}
                        >
                          Ask the agent about this selection
                        </Button>
                      )}
                      <Button
                        touchTarget
                        onClick={() => {
                          setSelected(undefined);
                        }}
                      >
                        Clear selection
                      </Button>
                    </div>
                  )}
                </div>
              )}
              {located.inline.get(index)?.map(({ thread, position }) => (
                <div key={thread.id} className="sticky left-0 w-[100cqw] min-w-0 px-2">
                  <ReviewThreadCard thread={thread} position={position} controls={controls} />
                </div>
              ))}
            </Fragment>
          ))}
          {visibleRows < rows.length && (
            <div className="sticky left-0 w-[100cqw]">
              <Button
                touchTarget
                onClick={() => {
                  setVisibleRows((count) => count + ROW_BATCH_SIZE);
                }}
              >
                Show more diff lines
              </Button>
            </div>
          )}
        </div>
      </div>
      <OutdatedReviewThreads threads={located.outdated} controls={controls} />
    </div>
  );
}
