import { BOARD_STAGES, type BoardStage, type Project } from '@app/protocol';
import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { cx } from '../../ui/cx';
import { StatusDot } from '../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { handleCardNavigation } from './board-focus';
import type { BoardColumnView } from './board-filter';
import { STAGE_HUES, sessionCount, stageLabel } from './board-state';
import { ColumnCards } from './BoardColumn';

/** Props of {@link MobileBoard}. */
export interface MobileBoardProps {
  /** The columns, or null while the board loads. */
  columns: readonly BoardColumnView[] | null;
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
export function MobileBoard({ columns, selected, onSelect, project }: MobileBoardProps) {
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const column = columns?.find((candidate) => candidate.stage === selected);

  // The strip scrolls sideways at 390px: keep the selected tab in view.
  useEffect(() => {
    tabs.current[BOARD_STAGES.indexOf(selected)]?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [selected]);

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
        className="flex flex-none gap-0.5 overflow-x-auto border-b border-line px-2 [scrollbar-width:none]"
      >
        {BOARD_STAGES.map((stage, index) => {
          const isSelected = stage === selected;
          const total = columns?.find((candidate) => candidate.stage === stage)?.total;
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
              aria-label={
                total === undefined
                  ? stageLabel(stage)
                  : `${stageLabel(stage)}, ${sessionCount(total)}`
              }
              tabIndex={isSelected ? 0 : -1}
              onClick={() => {
                onSelect(stage);
              }}
              onKeyDown={(event) => {
                onTabKeyDown(event, index);
              }}
              className={cx(
                'inline-flex h-[46px] flex-none items-center gap-2 border-0 border-b-2 bg-transparent px-3 text-ui font-medium',
                isSelected
                  ? cx('border-b-current', TONE_TEXT_CLASS[STAGE_HUES[stage]])
                  : 'border-b-transparent text-ink-2',
              )}
            >
              <StatusDot tone={STAGE_HUES[stage]} />
              {stageLabel(stage)}
              {total !== undefined && (
                <span
                  className={cx(
                    'num text-secondary font-normal',
                    isSelected ? 'text-ink-2' : 'text-ink-3',
                  )}
                >
                  {total}
                </span>
              )}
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
          searching={false}
          project={project}
        />
      </div>
    </div>
  );
}
