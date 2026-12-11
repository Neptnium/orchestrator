import type { ReactNode } from 'react';
import { cx } from './cx';

/** Props of {@link MenuItemView}. */
export interface MenuItemViewProps {
  /** Item text, 14px ink. */
  label: string;
  /** One-line explanation under the label, 12px (ink-3, ink-2 when selected). */
  description?: string;
  /** Badge or icon before the label. */
  leading?: ReactNode;
  /** Selected look: surface-3 fill. */
  selected?: boolean;
  /** Dimmed look (ink-4). */
  disabled?: boolean;
  /** Extra classes. */
  className?: string;
}

/**
 * The look of one menu row (radius 8, padding 8 × 10), without behaviour:
 * `Menu` wraps it in a focusable `menuitemradio`, and static previews (the
 * gallery) can draw it alone.
 *
 * @param props - Label, description, leading element and state.
 * @returns The row content.
 */
export function MenuItemView({
  label,
  description,
  leading,
  selected = false,
  disabled = false,
  className,
}: MenuItemViewProps) {
  return (
    <span
      className={cx(
        'flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left',
        selected && 'bg-surface-3',
        className,
      )}
    >
      {leading}
      <span className="flex min-w-0 flex-col">
        <span className={cx('text-ui', disabled ? 'text-ink-4' : 'text-ink')}>{label}</span>
        {description !== undefined && (
          <span
            className={cx(
              'text-meta',
              disabled ? 'text-ink-4' : selected ? 'text-ink-2' : 'text-ink-3',
            )}
          >
            {description}
          </span>
        )}
      </span>
    </span>
  );
}
