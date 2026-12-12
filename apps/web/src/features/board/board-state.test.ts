import {
  BOARD_STAGES,
  BOARD_STATES,
  BOARD_STATE_INFO,
  BOARD_TONES,
  type BoardState,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { board, workers } from '../../../test/fixtures/v2';
import { STATUS_TONES, TONE_TEXT_CLASS } from '../../ui/tone';
import {
  BOARD_STATE_GLYPHS,
  BOARD_TONE_HUES,
  STAGE_EMPTY_TEXT,
  STAGE_HUES,
  boardStatePresentation,
  sessionCount,
  stageLabel,
  type BoardStateGlyph,
} from './board-state';

describe('board state presentation', () => {
  it.each(BOARD_STATES.map((state) => [state] as const))(
    '%s has a label, a token hue and a glyph',
    (state) => {
      const shown = boardStatePresentation(state);
      expect(shown.label).toBe(BOARD_STATE_INFO[state].label);
      expect(shown.label.trim()).not.toBe('');
      expect(STATUS_TONES).toContain(shown.hue);
      expect(TONE_TEXT_CLASS[shown.hue]).toMatch(/^text-(blue|pink|orange|green|red|ink-3)$/);
      expect(shown.hue).toBe(BOARD_TONE_HUES[BOARD_STATE_INFO[state].tone]);
      // The spinner means "something runs": exactly the protocol's in-progress states.
      expect(shown.glyph === 'spinner').toBe(BOARD_STATE_INFO[state].inProgress);
    },
  );

  it('labels every state differently', () => {
    const labels = BOARD_STATES.map((state) => boardStatePresentation(state).label);
    expect(new Set(labels).size).toBe(BOARD_STATES.length);
  });

  it('maps the colour families to SPEC.md "Status colours"', () => {
    expect(Object.keys(BOARD_TONE_HUES).sort()).toEqual([...BOARD_TONES].sort());
    expect(BOARD_TONE_HUES).toEqual({
      progress: 'blue',
      fixing: 'pink',
      attention: 'orange',
      success: 'green',
      danger: 'red',
      neutral: 'idle',
    });
    expect(STAGE_HUES).toEqual({
      building: 'blue',
      validating: 'pink',
      in_review: 'orange',
      ready: 'green',
    });
  });

  it('draws the glyphs of V2BoardCards.html', () => {
    const expected: Partial<Record<BoardState, BoardStateGlyph>> = {
      working: 'spinner',
      fixing_ci: 'spinner',
      checks_running: 'spinner',
      needs_input: 'message',
      awaiting_review: 'none',
      approved: 'check',
      failed: 'cross',
      idle: 'idle',
    };
    for (const [state, glyph] of Object.entries(expected)) {
      expect(BOARD_STATE_GLYPHS[state as BoardState]).toBe(glyph);
    }
  });

  it('shows the states and hues of SPEC.md sample table on the cctf-2 board', () => {
    const cards = board.columns.flatMap((column) => column.cards);
    const onBoard = workers.filter((worker) => worker.stage !== null);
    expect(cards).toHaveLength(onBoard.length);
    for (const worker of onBoard) {
      const card = cards.find((candidate) => candidate.sessionId === worker.summary.id);
      expect(card).toBeDefined();
      const shown = boardStatePresentation(card!.state);
      expect(shown.label).toBe(worker.state);
      expect(shown.hue).toBe(worker.tone);
    }
  });

  it('names stages, empty columns and counts', () => {
    expect(BOARD_STAGES.map(stageLabel)).toEqual(['Building', 'Validating', 'In review', 'Ready']);
    expect(STAGE_EMPTY_TEXT.in_review).toBe('No sessions in review');
    expect(sessionCount(1)).toBe('1 session');
    expect(sessionCount(0)).toBe('0 sessions');
    expect(sessionCount(4)).toBe('4 sessions');
  });
});
