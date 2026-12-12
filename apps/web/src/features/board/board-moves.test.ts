import { buildBoard, type BoardSessionSource } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { project, workerBySlug, workers } from '../../../test/fixtures/v2';
import { MAX_NAMED_MOVES, boardMoves, describeBoardMoves } from './board-moves';

/** The cctf-2 sessions, with some replaced. */
function sessionsWith(...changed: BoardSessionSource[]): BoardSessionSource[] {
  return workers.map(
    (worker) => changed.find((session) => session.id === worker.summary.id) ?? worker.summary,
  );
}

/** star-trails once its review is approved (In review to Ready). */
function approvedStarTrails(): BoardSessionSource {
  const summary = workerBySlug('star-trails').summary;
  return { ...summary, pullRequest: { ...summary.pullRequest!, review: 'approved' } };
}

describe('board moves', () => {
  const before = buildBoard(project.id, sessionsWith());

  it('finds nothing before the first board, or when nothing moved', () => {
    expect(boardMoves(null, before)).toEqual([]);
    expect(boardMoves(before, null)).toEqual([]);
    expect(boardMoves(before, buildBoard(project.id, sessionsWith()))).toEqual([]);
  });

  it('finds a card that changed column', () => {
    const after = buildBoard(project.id, sessionsWith(approvedStarTrails()));
    const moves = boardMoves(before, after);
    expect(moves).toEqual([
      {
        sessionId: workerBySlug('star-trails').summary.id,
        title: workerBySlug('star-trails').title,
        from: 'in_review',
        to: 'ready',
      },
    ]);
    expect(describeBoardMoves(moves)).toBe(
      `“${workerBySlug('star-trails').title}” moved to Ready.`,
    );
  });

  it('ignores cards that only change state, appear or leave', () => {
    const elfRun = workerBySlug('elf-run').summary;
    const idle = { ...elfRun, activity: 'idle' as const };
    const archived = { ...workerBySlug('speed-trap').summary, archivedAt: elfRun.updatedAt };
    const after = buildBoard(project.id, sessionsWith(idle, archived));
    expect(boardMoves(before, after)).toEqual([]);
    expect(boardMoves(after, before)).toEqual([]);
  });

  it('counts the moves instead of naming them beyond a few', () => {
    const move = { sessionId: 'x', title: 't', from: 'building', to: 'ready' } as const;
    expect(describeBoardMoves([])).toBe('');
    expect(describeBoardMoves(Array.from({ length: MAX_NAMED_MOVES }, () => move))).toBe(
      Array.from({ length: MAX_NAMED_MOVES }, () => '“t” moved to Ready.').join(' '),
    );
    expect(describeBoardMoves(Array.from({ length: MAX_NAMED_MOVES + 1 }, () => move))).toBe(
      `${MAX_NAMED_MOVES + 1} sessions changed column.`,
    );
  });
});
