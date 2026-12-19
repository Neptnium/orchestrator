import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import { TONE_TEXT_CLASS } from '../../ui/tone';
import type { SessionDisplayState } from './session-state';

/** Props of {@link SessionStatusIcon}. */
export interface SessionStatusIconProps {
  /** What to draw. */
  state: SessionDisplayState;
  /** Width and height in pixels; 14 by default. */
  size?: number;
  /** Extra classes. */
  className?: string;
}

/**
 * The 14px status icon of a session row (SPEC.md "Sidebar", session row), in
 * the state's hue: the dotted spinner while something runs, a hollow circle
 * when it rests (ink-3 when idle, orange while a review waits), an amber
 * question mark (no circle) when it needs input, a check once ready, a cross when it failed and a
 * square once stopped. Decorative: the row names the state in text.
 *
 * @param props - State, size, extra classes.
 * @returns The icon.
 */
export function SessionStatusIcon({ state, size = 14, className }: SessionStatusIconProps) {
  const hue = TONE_TEXT_CLASS[state.tone];
  switch (state.icon) {
    case 'spinner':
      return <Spinner tone={state.tone} size={size} className={className} />;
    case 'message':
      return (
        <Icon
          name="question"
          size={size}
          strokeWidth={2}
          className={cx('flex-none', hue, className)}
        />
      );
    case 'check':
      return (
        <Icon
          name="check"
          size={size}
          strokeWidth={2.25}
          className={cx('flex-none', hue, className)}
        />
      );
    case 'failed':
      return (
        <Icon name="x" size={size} strokeWidth={2.25} className={cx('flex-none', hue, className)} />
      );
    case 'stopped':
      return (
        <span
          aria-hidden="true"
          style={{ width: size, height: size }}
          className={cx('inline-flex flex-none items-center justify-center', className)}
        >
          <span className="size-[8px] rounded-[2px] border-[1.5px] border-ink-3" />
        </span>
      );
    case 'circle':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden="true"
          focusable="false"
          className={cx('flex-none', hue, className)}
        >
          <circle cx="12" cy="12" r="6" />
        </svg>
      );
  }
}
