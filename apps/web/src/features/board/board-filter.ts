import type { Board, BoardCard, BoardStage } from '@app/protocol';

/*
 * The board's search, client side: a card matches when every word of the
 * query appears in its title, its branch or its pull request number ("#96"
 * or "96"), ignoring case and accents. The columns stay; each keeps its
 * matching cards and its total.
 */

/** A column as the board draws it, after the search. */
export interface BoardColumnView {
  /** Stage of the column. */
  stage: BoardStage;
  /** Cards to draw: the matching ones, in board order (all of them without a query). */
  cards: readonly BoardCard[];
  /** Cards in the column before the search. */
  total: number;
}

/** The board as drawn, after the search. */
export interface BoardView {
  /** The four columns, in stage order. */
  columns: readonly BoardColumnView[];
  /** True when a query filters the cards. */
  searching: boolean;
  /** Matching cards over all columns (every card without a query). */
  matches: number;
  /** Cards over all columns. */
  total: number;
}

/**
 * Folds text for matching: decomposes accents and drops them, lower case.
 *
 * @param text - Any text.
 * @returns The folded text ("Noël" gives "noel").
 */
export function foldSearchText(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Splits a query into folded words.
 *
 * @param query - What the user typed.
 * @returns The words; empty for a blank query.
 */
export function searchWords(query: string): string[] {
  return foldSearchText(query)
    .split(/\s+/)
    .filter((word) => word !== '');
}

/**
 * The folded text a card is searched in: title, branch and `#<number>`.
 *
 * @param card - The card.
 * @returns The text.
 */
function searchableText(card: BoardCard): string {
  const parts = [card.title, card.branch ?? ''];
  if (card.pullRequest !== null) parts.push(`#${card.pullRequest.number}`);
  return foldSearchText(parts.join('\n'));
}

/**
 * Tells whether a card matches every word of a query.
 *
 * @param card - The card.
 * @param words - Folded query words ({@link searchWords}); none matches every card.
 * @returns True when each word appears in the title, branch or pull request number.
 */
export function cardMatches(card: BoardCard, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const text = searchableText(card);
  return words.every((word) => text.includes(word));
}

/**
 * Applies a query to a board.
 *
 * @param board - The board.
 * @param query - What the user typed; blank shows every card.
 * @returns The columns with their matching cards and totals, and the counts.
 */
export function filterBoard(board: Board, query: string): BoardView {
  const words = searchWords(query);
  const columns = board.columns.map((column) => ({
    stage: column.stage,
    cards: words.length === 0 ? column.cards : column.cards.filter((c) => cardMatches(c, words)),
    total: column.cards.length,
  }));
  return {
    columns,
    searching: words.length > 0,
    matches: columns.reduce((sum, column) => sum + column.cards.length, 0),
    total: columns.reduce((sum, column) => sum + column.total, 0),
  };
}
