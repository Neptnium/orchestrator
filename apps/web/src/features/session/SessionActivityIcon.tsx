import type { SessionActivity } from '@app/protocol';
import { SESSION_ACTIVITY_LABELS } from '../../lib/status';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IdleCircle } from '../../ui/IdleCircle';
import { Spinner } from '../../ui/Spinner';

/** Props of {@link SessionActivityIcon}. */
export interface SessionActivityIconProps {
  /** The session's activity state. */
  activity: SessionActivity;
  /** Width and height in pixels; 14 by default (12 in the phone header). */
  size?: number;
  /** Give it the state label as accessible name; decorative by default (a label is nearby). */
  labelled?: boolean;
  /** Extra classes. */
  className?: string;
}

/**
 * Status icon of a session row (SPEC.md "Sidebar", session row): blue spinner
 * while working, amber question mark (no circle) when it waits on you, idle circle
 * when it waits for a prompt, grey spinner while starting or stopping, a
 * square once stopped and a red cross when it failed.
 *
 * @param props - Activity, size, labelling.
 * @returns The icon.
 */
export function SessionActivityIcon({
  activity,
  size = 14,
  labelled = false,
  className,
}: SessionActivityIconProps) {
  const label = labelled ? SESSION_ACTIVITY_LABELS[activity] : undefined;
  switch (activity) {
    case 'working':
      return <Spinner tone="blue" size={size} label={label} className={className} />;
    case 'starting':
    case 'stopping':
      return <Spinner tone="idle" size={size} label={label} className={className} />;
    case 'idle':
      return <IdleCircle size={size} label={label} className={className} />;
    case 'needs_input':
    case 'blocked':
      return (
        <Icon
          name="question"
          size={size}
          strokeWidth={2}
          title={label}
          className={cx('flex-none text-orange', className)}
        />
      );
    case 'stopped':
    case 'disconnected':
      return (
        <span
          role={label === undefined ? undefined : 'img'}
          aria-label={label}
          aria-hidden={label === undefined ? true : undefined}
          style={{ width: size, height: size }}
          className={cx('inline-flex flex-none items-center justify-center', className)}
        >
          <span className="size-[8px] rounded-[2px] border-[1.5px] border-ink-3" />
        </span>
      );
    case 'failed':
      return (
        <Icon
          name="x"
          size={size}
          strokeWidth={2.25}
          title={label}
          className={cx('flex-none text-red', className)}
        />
      );
  }
}
