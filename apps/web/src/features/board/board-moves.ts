import type { Board, BoardStage } from '@app/protocol';
import { stageLabel } from './board-state';

/*
 * Cards that changed column between two versions of a board, and the
 * sentence a screen reader hears about them (a polite live region).
 */

/** A card that changed column. */
export interface BoardMove {
  /** Session of the card. */
  sessionId: string;
  /** Its title, as on the card. */
  title: string;
  /** Column it left. */
  from: BoardStage;
  /** Column it is in now. */
  to: BoardStage;
}

/** Beyond this many moves at once (a reconnection), the announcement only counts them. */
export const MAX_NAMED_MOVES = 3;

/**
 * Lists the cards whose column changed between two boards.
 *
 * @remarks
 * Cards that appear or disappear are not moves. Nothing moves before the
 * first board arrives.
 *
 * @param previous - The board before, or null.
 * @param next - The board now, or null.
 * @returns The moves, in the new board's order.
 */
export function boardMoves(previous: Board | null, next: Board | null): BoardMove[] {
  if (previous === null || next === null) return [];
  const before = new Map<string, BoardStage>();
  for (const column of previous.columns) {
    for (const card of column.cards) before.set(card.sessionId, column.stage);
  }
  const moves: BoardMove[] = [];
  for (const column of next.columns) {
    for (const card of column.cards) {
      const from = before.get(card.sessionId);
      if (from !== undefined && from !== column.stage) {
        moves.push({ sessionId: card.sessionId, title: card.title, from, to: column.stage });
      }
    }
  }
  return moves;
}

/**
 * Words the moves for a screen reader.
 *
 * @param moves - Cards that changed column.
 * @returns One sentence per move (“elf-run” moved to In review.), a count
 *   beyond {@link MAX_NAMED_MOVES}, or "" when nothing moved.
 */
export function describeBoardMoves(moves: readonly BoardMove[]): string {
  if (moves.length === 0) return '';
  if (moves.length > MAX_NAMED_MOVES) return `${moves.length} sessions changed column.`;
  return moves.map((move) => `“${move.title}” moved to ${stageLabel(move.to)}.`).join(' ');
}
