import { cx } from './cx';
import { TONE_BG_CLASS, type StatusTone } from './tone';

/** Props of {@link StatusDot}. */
export interface StatusDotProps {
  /** Status hue; `idle` draws a hollow ink-3 ring. */
  tone: StatusTone;
  /** Diameter in pixels; SPEC's 8 by default (6 for activity dots). */
  size?: number;
  /** Accessible name; without it the dot is decorative (a label next to it says the state). */
  label?: string;
  /** Extra classes. */
  className?: string;
}

/**
 * Round status dot of SPEC.md "Status dot".
 *
 * @param props - Tone, size, optional accessible name.
 * @returns The dot.
 */
export function StatusDot({ tone, size = 8, label, className }: StatusDotProps) {
  return (
    <span
      role={label === undefined ? undefined : 'img'}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      style={{ width: size, height: size }}
      className={cx(
        'inline-block flex-none rounded-full',
        tone === 'idle' ? 'border-[1.5px] border-ink-3' : TONE_BG_CLASS[tone],
        className,
      )}
    />
  );
}
