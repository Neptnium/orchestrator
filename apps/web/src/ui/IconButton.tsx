import type { ComponentPropsWithRef } from 'react';
import { CountBadge } from './CountBadge';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { StatusDot } from './StatusDot';
import type { StatusTone } from './tone';

/** Box size of an {@link IconButton}: 34 in the top bar, 28 for row and message actions, 24 in session rows. */
export type IconButtonSize = 34 | 28 | 24;

/** Box classes of each size. */
const SIZE_CLASSES: Record<IconButtonSize, string> = {
  34: 'size-[34px]',
  28: 'size-7',
  24: 'size-6',
};

/** Props of {@link IconButton}. */
export interface IconButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'children'> {
  /** Which icon. */
  icon: IconName;
  /** Accessible name (the button has no visible text). Wrap in a `Tooltip` to show it on hover. */
  label: string;
  /** Box size; 34 by default. */
  size?: IconButtonSize;
  /** Icon size; 16 by default (SPEC uses 14 or 12 in dense rows). */
  iconSize?: number;
  /** ink-3 instead of ink-2 (row actions, message actions). */
  muted?: boolean;
  /**
   * Toggle state (panel switches): sets `aria-pressed` and the active look
   * (surface-2 fill, ink). Leave undefined for a plain action button.
   */
  pressed?: boolean;
  /** Count in a light circle at the top right (Files 48); added to the accessible name. */
  count?: number;
  /** What the count counts, read after it in the accessible name ("Files, 48 changed"). */
  countLabel?: string;
  /** Small activity dot at the icon's top right; ring colour from `--v2-dot-ring`. */
  dot?: StatusTone;
}

/**
 * Icon-only ghost button of SPEC.md (top-bar icon button), with hover fill,
 * optional pressed state, count badge and activity dot.
 *
 * @param props - Native button props, icon, accessible label and states.
 *   `type` defaults to `button`.
 * @returns The button.
 */
export function IconButton({
  icon,
  label,
  size = 34,
  iconSize = 16,
  muted = false,
  pressed,
  count,
  countLabel,
  dot,
  type = 'button',
  className,
  ...rest
}: IconButtonProps) {
  const suffix = countLabel === undefined ? '' : ` ${countLabel}`;
  return (
    <button
      type={type}
      aria-label={count === undefined ? label : `${label}, ${count}${suffix}`}
      aria-pressed={pressed}
      className={cx(
        'hov relative inline-flex flex-none items-center justify-center rounded-control border-0 disabled:text-ink-4',
        SIZE_CLASSES[size],
        pressed === true ? 'bg-surface-2 text-ink' : 'bg-transparent',
        pressed !== true && (muted ? 'text-ink-3' : 'text-ink-2'),
        className,
      )}
      {...rest}
    >
      <span className="relative inline-flex">
        <Icon name={icon} size={iconSize} />
        {dot !== undefined && (
          <StatusDot
            tone={dot}
            size={6}
            className="absolute -top-0.5 -right-[3px] shadow-[0_0_0_2px_var(--v2-dot-ring,var(--color-panel))]"
          />
        )}
      </span>
      {count !== undefined && <CountBadge count={count} variant="overlay" />}
    </button>
  );
}
