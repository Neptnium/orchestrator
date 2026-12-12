import { BOARD_STAGES, type BoardStage, type Project } from '@app/protocol';
import { useId, useRef, type KeyboardEvent } from 'react';
import { cx } from '../../ui/cx';
import { StatusDot } from '../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { handleCardNavigation } from './board-focus';
import type { BoardColumnView } from './board-filter';
import { STAGE_HUES, stageLabel } from './board-state';
import { ColumnCards, columnCount } from './BoardColumn';

/** Props of {@link MobileBoard}. */
export interface MobileBoardProps {
  /** The columns, or null while the board loads. */
  columns: readonly BoardColumnView[] | null;
  /** Whether to show filtered counts and empty states. */
  searching: boolean;
  /** The stage whose cards are shown. */
  selected: BoardStage;
  /** Shows another stage. */
  onSelect: (stage: BoardStage) => void;
  /** The project (branch prefix, "+ Task"), or null until it loads. */
  project: Project | null;
}

/** Keys that move between the stage tabs. */
const TAB_KEYS: Readonly<Record<string, (index: number, count: number) => number>> = {
  ArrowRight: (index, count) => (index + 1) % count,
  ArrowLeft: (index, count) => (index - 1 + count) % count,
  Home: () => 0,
  End: (_index, count) => count - 1,
};

/**
 * The phone board of V2MobileBoard.html: a tab strip of the four stages
 * (dot, name, count; the selected one underlined in its hue), and the cards
 * of the selected stage in one scrolling panel.
 *
 * @remarks
 * Tabs follow the ARIA tabs pattern: one tab stop, Left and Right (and Home,
 * End) select the neighbouring stage. Up and Down move between the cards.
 *
 * @param props - Columns, selected stage and its setter, project.
 * @returns The tab strip and the panel.
 */
export function MobileBoard({ columns, searching, selected, onSelect, project }: MobileBoardProps) {
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const column = columns?.find((candidate) => candidate.stage === selected);

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = TAB_KEYS[event.key]?.(index, BOARD_STAGES.length);
    const stage = next === undefined ? undefined : BOARD_STAGES[next];
    if (next === undefined || stage === undefined) return;
    event.preventDefault();
    onSelect(stage);
    tabs.current[next]?.focus();
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={handleCardNavigation}>
      <div
        role="tablist"
        aria-label="Stages"
        className="grid flex-none grid-cols-4 gap-0.5 border-b border-line px-1"
      >
        {BOARD_STAGES.map((stage, index) => {
          const isSelected = stage === selected;
          const track = columns?.find((candidate) => candidate.stage === stage);
          const count = columnCount(
            stage,
            track?.cards.length ?? null,
            track?.total ?? 0,
            searching,
          );
          return (
            <button
              key={stage}
              ref={(element) => {
                tabs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${stage}`}
              aria-selected={isSelected}
              aria-controls={`${id}-panel`}
              aria-label={count.name}
              tabIndex={isSelected ? 0 : -1}
              onClick={() => {
                onSelect(stage);
              }}
              onKeyDown={(event) => {
                onTabKeyDown(event, index);
              }}
              className={cx(
                'flex min-h-[46px] min-w-0 flex-wrap items-center justify-center gap-x-1.5 border-0 border-b-2 bg-transparent px-0.5 text-secondary font-medium',
                isSelected
                  ? cx('border-b-current', TONE_TEXT_CLASS[STAGE_HUES[stage]])
                  : 'border-b-transparent text-ink-2',
              )}
            >
              <span>{stageLabel(stage)}</span>
              <span aria-hidden className="inline-flex items-center gap-1">
                <StatusDot tone={STAGE_HUES[stage]} size={6} />
                <span
                  className={cx(
                    'num text-meta font-normal',
                    isSelected ? 'text-ink-2' : 'text-ink-3',
                  )}
                >
                  {count.visible}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-tab-${selected}`}
        aria-busy={columns === null}
        data-board-stage={selected}
        tabIndex={column?.cards.length === 0 ? 0 : undefined}
        className="min-h-0 flex-1 overflow-y-auto p-3 pb-[calc(24px+env(safe-area-inset-bottom))]"
      >
        <ColumnCards
          stage={selected}
          cards={column?.cards ?? null}
          searching={searching}
          project={project}
        />
      </div>
    </div>
  );
}
