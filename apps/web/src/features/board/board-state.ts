import {
  BOARD_STAGE_LABELS,
  BOARD_STATE_INFO,
  type BoardStage,
  type BoardState,
  type BoardTone,
} from '@app/protocol';
import type { StatusTone } from '../../ui/tone';

/*
 * How the board draws stages and card states (docs/design/v2/SPEC.md
 * "Status colours", preview/V2BoardCards.html). Labels, colour families and
 * spinners come from the protocol's BOARD_STATE_INFO; this file maps them to
 * the design's hues and glyphs.
 */

/** Hue of each of the protocol's colour families. */
export const BOARD_TONE_HUES: Readonly<Record<BoardTone, StatusTone>> = {
  progress: 'blue',
  fixing: 'pink',
  attention: 'orange',
  success: 'green',
  danger: 'red',
  neutral: 'idle',
};

/** Hue of each column: its dot, its name, and the underline of its phone tab. */
export const STAGE_HUES: Readonly<Record<BoardStage, StatusTone>> = {
  building: 'blue',
  validating: 'pink',
  in_review: 'orange',
  ready: 'green',
};

/**
 * What an empty column says (the Building one also offers "+ Task", new
 * tasks start there).
 */
export const STAGE_EMPTY_TEXT: Readonly<Record<BoardStage, string>> = {
  building: 'No sessions building',
  validating: 'No sessions validating',
  in_review: 'No sessions in review',
  ready: 'No sessions ready',
};

/**
 * Glyph before a card's state label: the dotted spinner while something
 * runs, the message icon when the user must answer, a check once it is
 * good, a crossed circle when it failed, the idle circle, the stopped
 * square, or nothing (a waiting state such as "Awaiting review").
 */
export type BoardStateGlyph =
  'spinner' | 'message' | 'check' | 'cross' | 'idle' | 'stopped' | 'none';

/** Glyph of every card state (V2BoardCards.html draws one of each kind). */
export const BOARD_STATE_GLYPHS: Readonly<Record<BoardState, BoardStateGlyph>> = {
  starting: 'spinner',
  working: 'spinner',
  needs_input: 'message',
  idle: 'idle',
  stopped: 'stopped',
  failed: 'cross',
  fixing_ci: 'spinner',
  fixing_conflicts: 'spinner',
  fixing_review: 'spinner',
  checks_failed: 'cross',
  not_mergeable: 'cross',
  checks_running: 'spinner',
  changes_requested: 'none',
  awaiting_review: 'none',
  approved: 'check',
  checks_passing: 'check',
  ready_to_merge: 'check',
  merged: 'check',
  closed: 'none',
};

/** How a card shows its state. */
export interface BoardStatePresentation {
  /** Label, as the protocol words it ("Fixing CI failures"). */
  label: string;
  /** Hue of the label and the glyph. */
  hue: StatusTone;
  /** Glyph before the label. */
  glyph: BoardStateGlyph;
}

/**
 * How a card shows a state.
 *
 * @param state - The card's state.
 * @returns Its label, hue and glyph.
 */
export function boardStatePresentation(state: BoardState): BoardStatePresentation {
  const info = BOARD_STATE_INFO[state];
  return { label: info.label, hue: BOARD_TONE_HUES[info.tone], glyph: BOARD_STATE_GLYPHS[state] };
}

/**
 * Title of a stage, as the board shows it.
 *
 * @param stage - The stage.
 * @returns "Building", "Validating", "In review" or "Ready".
 */
export function stageLabel(stage: BoardStage): string {
  return BOARD_STAGE_LABELS[stage];
}

/**
 * Counts sessions in words, for accessible names ("1 session", "4 sessions").
 *
 * @param count - How many.
 * @returns The phrase.
 */
export function sessionCount(count: number): string {
  return `${count} ${count === 1 ? 'session' : 'sessions'}`;
}
