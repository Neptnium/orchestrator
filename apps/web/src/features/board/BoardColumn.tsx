import type { BoardCard as BoardCardData, BoardStage } from '@app/protocol';
import { cx } from '../../ui/cx';
import { StatusDot } from '../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import { BoardCard } from './BoardCard';
import { sessionCount, STAGE_EMPTY_TEXT, STAGE_HUES, stageLabel } from './board-state';
import { EmptyColumn } from './EmptyColumn';

/** Placeholder cards per column while the board loads. */
const LOADING_CARDS = 2;

/**
 * What a column's count says: the cards, or the matches out of them while
 * searching.
 *
 * @param stage - The column's stage.
 * @param shown - Cards drawn (the matches), or null while loading.
 * @param total - Cards in the column.
 * @param searching - Whether a query filters the cards.
 * @returns The visible count and the column's accessible name.
 */
export function columnCount(
  stage: BoardStage,
  shown: number | null,
  total: number,
  searching: boolean,
): { visible: string; name: string } {
  const label = stageLabel(stage);
  if (shown === null) return { visible: '', name: `${label}, loading` };
  if (searching) {
    return {
      visible: `${shown} of ${total}`,
      name: `${label}, ${shown} of ${sessionCount(total)} match`,
    };
  }
  return { visible: String(total), name: `${label}, ${sessionCount(total)}` };
}

/** Props of {@link ColumnCards}. */
export interface ColumnCardsProps {
  /** The column's stage. */
  stage: BoardStage;
  /** Cards to draw, or null while the board loads. */
  cards: readonly BoardCardData[] | null;
  /** Whether a query filters the cards (an empty column then says "No matches"). */
  searching: boolean;
  /** The project's branch prefix, or null when unknown. */
  branchPrefix: string | null;
}

/**
 * The cards of a column, stacked 10px apart: placeholders while loading,
 * the empty state when there are none.
 *
 * @param props - Stage, cards, search state, branch prefix.
 * @returns The list, the placeholders or the empty state.
 */
export function ColumnCards({ stage, cards, searching, branchPrefix }: ColumnCardsProps) {
  if (cards === null) {
    return (
      <div aria-hidden className="flex flex-col gap-2.5">
        {Array.from({ length: LOADING_CARDS }, (_, index) => (
          <div key={index} className="h-[118px] rounded-card border border-line bg-surface/60" />
        ))}
      </div>
    );
  }
  if (cards.length === 0) {
    return (
      <EmptyColumn
        text={searching ? 'No matches' : STAGE_EMPTY_TEXT[stage]}
        newTask={!searching && stage === 'building'}
      />
    );
  }
  return (
    <ul role="list" className="m-0 flex list-none flex-col gap-2.5 p-0">
      {cards.map((card) => (
        <li key={card.sessionId}>
          <BoardCard card={card} branchPrefix={branchPrefix} />
        </li>
      ))}
    </ul>
  );
}

/** Props of {@link BoardColumn}. */
export interface BoardColumnProps extends ColumnCardsProps {
  /** Cards in the column before the search. */
  total: number;
  /** Draw the hairline on its left (every column but the first). */
  divided: boolean;
}

/**
 * A desktop column (SPEC.md "Board card", column header): the stage dot, its
 * name in the stage's hue and the count over a hairline, then the cards,
 * which scroll on their own.
 *
 * @param props - Stage, cards, totals, search state, branch prefix, divider.
 * @returns The `section`.
 */
export function BoardColumn({
  stage,
  cards,
  total,
  searching,
  branchPrefix,
  divided,
}: BoardColumnProps) {
  const hue = STAGE_HUES[stage];
  const count = columnCount(stage, cards === null ? null : cards.length, total, searching);
  return (
    <section
      aria-label={count.name}
      data-board-stage={stage}
      className={cx('flex min-h-0 min-w-0 flex-col', divided && 'border-l border-line')}
    >
      <div className="box-content flex h-13 flex-none items-center gap-2.5 border-b border-line px-4">
        <StatusDot tone={hue} />
        <h2 className={cx('m-0 truncate text-ui font-medium', TONE_TEXT_CLASS[hue])}>
          {stageLabel(stage)}
        </h2>
        <span aria-hidden className="num ml-auto flex-none text-secondary text-ink-3">
          {count.visible}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <ColumnCards
          stage={stage}
          cards={cards}
          searching={searching}
          branchPrefix={branchPrefix}
        />
      </div>
    </section>
  );
}
