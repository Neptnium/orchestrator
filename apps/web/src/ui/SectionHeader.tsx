import type { ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

/**
 * Look of a {@link SectionHeader}: `panel` is the side panel's 15px 500 ink-2
 * header with a chevron, `settings` the 15px 600 ink heading above a group of
 * settings rows (20px top padding).
 */
export type SectionHeaderVariant = 'panel' | 'settings';

/** Props of {@link SectionHeader}. */
export interface SectionHeaderProps {
  /** Heading text. */
  title: string;
  /** Look; `panel` by default. */
  variant?: SectionHeaderVariant;
  /** Heading level; 3 by default. */
  level?: 2 | 3 | 4;
  /** Whether the section is open; with `onToggle`, the header is a disclosure button. */
  expanded?: boolean;
  /** Called when the disclosure button is pressed. */
  onToggle?: () => void;
  /** Id of the section body, for `aria-controls`. */
  controlsId?: string;
  /** Controls on the right (links, icon buttons), outside the disclosure button. */
  actions?: ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * Heading of a side panel section or a settings group. With `onToggle` the
 * title becomes a disclosure button (`aria-expanded`) whose chevron points
 * down when open and right when closed.
 *
 * @param props - Title, variant, level, disclosure state and actions.
 * @returns The header.
 */
export function SectionHeader({
  title,
  variant = 'panel',
  level = 3,
  expanded = true,
  onToggle,
  controlsId,
  actions,
  className,
}: SectionHeaderProps) {
  const Heading = level === 2 ? 'h2' : level === 3 ? 'h3' : 'h4';
  const text =
    variant === 'panel'
      ? 'text-[15px]/[22px] font-medium text-ink-2'
      : 'text-[15px]/[22px] font-semibold text-ink';
  return (
    <div
      className={cx('flex min-w-0 items-center gap-2', variant === 'settings' && 'pt-5', className)}
    >
      <Heading className={cx('m-0 min-w-0 flex-1', text)}>
        {onToggle === undefined ? (
          title
        ) : (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={controlsId}
            onClick={onToggle}
            className="flex w-full items-center gap-2 rounded-control border-0 bg-transparent p-0 text-left"
          >
            <span className="clip">{title}</span>
            <Icon
              name={expanded ? 'chevron-down' : 'chevron-right'}
              size={14}
              className="ml-auto flex-none text-ink-3"
            />
          </button>
        )}
      </Heading>
      {actions}
    </div>
  );
}
