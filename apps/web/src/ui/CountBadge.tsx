import { cx } from './cx';

/**
 * Look of a {@link CountBadge}: `overlay` is the 16px light circle pinned to
 * the top right of an icon button (Files 48), `mono` the boxed mono count of
 * the notifications header, `plain` a bare ink-3 number (board column counts).
 */
export type CountBadgeVariant = 'overlay' | 'mono' | 'plain';

/** Classes of each variant. */
const VARIANT_CLASSES: Record<CountBadgeVariant, string> = {
  overlay:
    'absolute top-0 right-0 h-4 min-w-4 rounded-pill bg-accent px-1 text-center font-ui text-glyph font-semibold text-on-light num',
  mono: 'inline-block rounded-chip bg-badge px-1.5 mono text-label/[18px] font-medium text-ink-2 num',
  plain: 'text-secondary text-ink-3 num',
};

/** Props of {@link CountBadge}. */
export interface CountBadgeProps {
  /** The number shown. */
  count: number;
  /** Look; `mono` by default. */
  variant?: CountBadgeVariant;
  /** Extra classes. */
  className?: string;
}

/**
 * A count with tabular figures. The `overlay` variant is hidden from assistive
 * technology: put the count in the owning button's accessible name instead.
 *
 * @param props - Count, variant.
 * @returns The badge.
 */
export function CountBadge({ count, variant = 'mono', className }: CountBadgeProps) {
  return (
    <span
      aria-hidden={variant === 'overlay' ? true : undefined}
      className={cx('num', VARIANT_CLASSES[variant], className)}
    >
      {count}
    </span>
  );
}
