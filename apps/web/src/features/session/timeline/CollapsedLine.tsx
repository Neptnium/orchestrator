import type { ReactNode } from 'react';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';

/** Props of {@link CollapsedLine}. */
export interface CollapsedLineProps {
  /** Leading 15px icon (a single action), or nothing. */
  icon?: ReactNode;
  /** The line's text. */
  children: ReactNode;
  /** Text after the label (a status such as "Failed"), not truncated. */
  suffix?: ReactNode;
  /** With `onToggle`: whether the details are shown (chevron down) or not (chevron right). */
  expanded?: boolean;
  /** Makes the line a disclosure button. */
  onToggle?: () => void;
  /** Id of the details, for `aria-controls`. */
  controlsId?: string;
  /** Extra classes. */
  className?: string;
}

/**
 * Collapsed line of SPEC.md "Chat blocks" (tool calls, notes, "Worked for
 * 52s"): 14px ink-3, an optional leading icon and, when it expands, a
 * disclosure button with a trailing chevron.
 *
 * @param props - Icon, text, suffix and disclosure state.
 * @returns The line.
 */
export function CollapsedLine({
  icon,
  children,
  suffix,
  expanded = false,
  onToggle,
  controlsId,
  className,
}: CollapsedLineProps) {
  const content = (
    <>
      {icon !== undefined && <span className="inline-flex flex-none">{icon}</span>}
      <span className="clip min-w-0">{children}</span>
      {suffix}
    </>
  );
  const base = 'inline-flex max-w-full min-h-7 items-center gap-2 text-ui text-ink-3';
  if (onToggle === undefined) return <div className={cx(base, className)}>{content}</div>;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controlsId}
      onClick={onToggle}
      className={cx(
        base,
        'hov -mx-1.5 self-start rounded-chip border-0 bg-transparent px-1.5 text-left mobile:min-h-10',
        className,
      )}
    >
      {content}
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} className="flex-none" />
    </button>
  );
}
