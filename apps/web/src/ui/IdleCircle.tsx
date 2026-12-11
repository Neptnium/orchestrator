import { cx } from './cx';

/** Props of {@link IdleCircle}. */
export interface IdleCircleProps {
  /** Width and height in pixels; 14 by default. */
  size?: number;
  /** Accessible name (for example "Idle"); without it the circle is decorative. */
  label?: string;
  /** Extra classes. */
  className?: string;
}

/**
 * Idle circle of SPEC.md: a hollow ink-3 ring, the resting counterpart of the
 * working spinner in session rows.
 *
 * @param props - Size, optional accessible name.
 * @returns The SVG element.
 */
export function IdleCircle({ size = 14, label, className }: IdleCircleProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      role={label === undefined ? undefined : 'img'}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      focusable="false"
      className={cx('flex-none text-ink-3', className)}
    >
      <circle cx="12" cy="12" r="6" />
    </svg>
  );
}
