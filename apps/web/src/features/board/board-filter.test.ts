import { describe, expect, it } from 'vitest';
import { board, workerBySlug } from '../../../test/fixtures/v2';
import { cardMatches, filterBoard, foldSearchText, searchWords } from './board-filter';

/**
 * The fixture slugs of the cards a query keeps, column by column.
 *
 * @param query - The query.
 * @returns Slugs per stage.
 */
function slugsFor(query: string): Record<string, string[]> {
  const view = filterBoard(board, query);
  return Object.fromEntries(
    view.columns.map((column) => [
      column.stage,
      column.cards.map((card) => card.title.match(/\(([^)]+)\)$/)?.[1] ?? card.title),
    ]),
  );
}

describe('board search', () => {
  it('folds case and accents', () => {
    expect(foldSearchText('Boule de Noël')).toBe('boule de noel');
    expect(searchWords('  Traînées   ÉTOILES ')).toEqual(['trainees', 'etoiles']);
    expect(searchWords('   ')).toEqual([]);
  });

  it('shows every card without a query', () => {
    const view = filterBoard(board, '');
    expect(view.searching).toBe(false);
    expect(view.matches).toBe(9);
    expect(view.total).toBe(9);
    expect(view.columns.map((column) => column.cards)).toEqual(
      board.columns.map((column) => column.cards),
    );
  });

  it('matches titles without case or accents', () => {
    expect(slugsFor('noel')).toEqual({
      building: [],
      validating: [],
      in_review: [],
      ready: ['christmas-bauble'],
    });
  });

  it('matches branches', () => {
    expect(slugsFor('uart').building).toEqual(['toy-debug-port']);
    expect(slugsFor('challenge-ideas').in_review).toEqual(['sleigh-bus']);
  });

  it('matches pull request numbers, with or without #', () => {
    expect(slugsFor('#96').in_review).toEqual(['star-trails']);
    expect(slugsFor('96').in_review).toEqual(['star-trails']);
    const view = filterBoard(board, '#9');
    expect(view.matches).toBe(4);
    // Oldest session first in each column (buildBoard): star-trails (#96) before speed-trap (#95).
    const numbers = view.columns
      .flatMap((column) => column.cards)
      .map((card) => card.pullRequest?.number);
    expect(numbers).toEqual([90, 96, 95, 94]);
  });

  it('needs every word to match, and keeps the four columns with their totals', () => {
    const view = filterBoard(board, 'IoT multi');
    expect(view.searching).toBe(true);
    expect(view.columns.map((column) => column.stage)).toEqual([
      'building',
      'validating',
      'in_review',
      'ready',
    ]);
    expect(view.columns.map((column) => [column.cards.length, column.total])).toEqual([
      [0, 4],
      [1, 1],
      [1, 3],
      [0, 1],
    ]);
    expect(view.matches).toBe(2);
    expect(view.total).toBe(9);
  });

  it('can match nothing', () => {
    const view = filterBoard(board, 'zzz');
    expect(view.matches).toBe(0);
    expect(view.columns.every((column) => column.cards.length === 0)).toBe(true);
  });

  it('checks a single card', () => {
    const card = board.columns[0]!.cards[0]!;
    expect(card.sessionId).toBe(workerBySlug('elf-run').summary.id);
    expect(cardMatches(card, [])).toBe(true);
    expect(cardMatches(card, ['elfe', 'gpx'])).toBe(true);
    expect(cardMatches(card, ['elfe', 'mqtt'])).toBe(false);
  });
});
