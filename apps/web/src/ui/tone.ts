/**
 * Status hue of SPEC.md "Status colours": blue (Building, Working), pink
 * (Validating, Fixing CI failures), orange (In review, Awaiting review, Needs
 * your input), green (Ready, Approved, Checks passing), red (Failed, Not
 * mergeable), violet (the orchestrator) and idle (ink-3, drawn hollow).
 */
export type StatusTone = 'blue' | 'pink' | 'orange' | 'green' | 'red' | 'violet' | 'idle';

/** Every status tone, in SPEC order. */
export const STATUS_TONES: readonly StatusTone[] = [
  'blue',
  'pink',
  'orange',
  'green',
  'red',
  'violet',
  'idle',
];

/** Text colour utility of each tone (labels, spinners and icons use `currentColor`). */
export const TONE_TEXT_CLASS: Record<StatusTone, string> = {
  blue: 'text-blue',
  pink: 'text-pink',
  orange: 'text-orange',
  green: 'text-green',
  red: 'text-red',
  violet: 'text-violet',
  idle: 'text-ink-3',
};

/** Background colour utility of each tone (status dots). */
export const TONE_BG_CLASS: Record<StatusTone, string> = {
  blue: 'bg-blue',
  pink: 'bg-pink',
  orange: 'bg-orange',
  green: 'bg-green',
  red: 'bg-red',
  violet: 'bg-violet',
  idle: 'bg-ink-3',
};
