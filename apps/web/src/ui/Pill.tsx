import type { ReactNode } from 'react';
import { cx } from './cx';

/** Props of {@link Pill}. */
export interface PillProps {
  /** Pill text. */
  children: ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * Fully rounded badge of SPEC.md (the PR's "open" state): 12px ink-2 on white 7%.
 *
 * @param props - Content.
 * @returns The pill.
 */
export function Pill({ children, className }: PillProps) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 rounded-pill bg-selected px-2 py-0.5 text-meta whitespace-nowrap text-ink-2',
        className,
      )}
    >
      {children}
    </span>
  );
}
