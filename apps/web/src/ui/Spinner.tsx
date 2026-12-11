import { cx } from './cx';
import { TONE_TEXT_CLASS, type StatusTone } from './tone';

/** Props of {@link Spinner}. */
export interface SpinnerProps {
  /** State colour; blue (working) by default. */
  tone?: StatusTone;
  /** Width and height in pixels; 14 by default. */
  size?: number;
  /** Accessible name (for example "Working"); without it the spinner is decorative. */
  label?: string;
  /** Extra classes. */
  className?: string;
}

/**
 * Working spinner of SPEC.md: a dotted ring in the state colour, turning
 * unless the user prefers reduced motion.
 *
 * @param props - Tone, size, optional accessible name.
 * @returns The SVG element.
 */
export function Spinner({ tone = 'blue', size = 14, label, className }: SpinnerProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      role={label === undefined ? undefined : 'img'}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      focusable="false"
      className={cx('spin flex-none', TONE_TEXT_CLASS[tone], className)}
    >
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" />
    </svg>
  );
}
