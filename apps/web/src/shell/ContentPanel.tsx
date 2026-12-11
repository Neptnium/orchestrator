import type { ReactNode } from 'react';
import { cx } from '../ui/cx';
import { MAIN_CONTENT_ID } from './focus-targets';
import { useShellLayout } from './layout';

/** Props of {@link ContentPanel}. */
export interface ContentPanelProps {
  /** Page content; the panel is a row (chat column, side panel). */
  children: ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * The inset content panel of SPEC.md: the rounded `#16171a` window with a
 * hairline border and a soft shadow, 10px from the right and bottom edges
 * (and the left edge when the sidebar is hidden). Full-bleed on phones.
 *
 * @param props - Content and classes.
 * @returns The `main` landmark.
 */
export function ContentPanel({ children, className }: ContentPanelProps) {
  const { isMobile, sidebarOpen } = useShellLayout();
  return (
    <main
      id={MAIN_CONTENT_ID}
      tabIndex={-1}
      className={cx(
        'flex min-h-0 min-w-0 flex-1 overflow-hidden bg-panel outline-none',
        !isMobile && 'mr-2.5 mb-2.5 rounded-panel border border-line shadow-panel',
        !isMobile && !sidebarOpen && 'ml-2.5',
        className,
      )}
    >
      {children}
    </main>
  );
}
