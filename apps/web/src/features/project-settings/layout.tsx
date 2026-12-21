import { createContext, useContext, type ReactNode } from 'react';
import { cx } from '../../ui/cx';

/*
 * Building blocks shared by the tabs, after the settings mockups: the
 * scrolling content column, section headings (15px 600) and the messages
 * under a row.
 */

/** Props of {@link TabScroll}. */
export interface TabScrollProps {
  /** Content. */
  children: ReactNode;
  /** Extra classes (the list tabs use a column with gaps). */
  className?: string;
}

/** Whether the content is already inside a tab's scroll area (a merged tab). */
const InsideTabScroll = createContext(false);

/**
 * Tells whether a component renders inside a tab's scroll area: a part of a
 * merged tab (Scripts in Sandbox, Cues in Agents) rather than a tab of its own.
 *
 * @returns True inside another {@link TabScroll}.
 */
export function useInsideTabScroll(): boolean {
  return useContext(InsideTabScroll);
}

/**
 * The scrolling content of a tab, under its title row: 28px side padding
 * (16px on phones), as the mockups draw it. Inside another one (a part of a
 * merged tab) it is a plain block with the given classes, so the tab keeps a
 * single scroll area.
 *
 * @param props - Content and classes.
 * @returns The scroll area.
 */
export function TabScroll({ children, className }: TabScrollProps) {
  const nested = useContext(InsideTabScroll);
  if (nested) return <div className={className}>{children}</div>;
  return (
    <InsideTabScroll value>
      <div
        className={cx(
          'min-h-0 flex-1 overflow-y-auto px-7 pb-7 mobile:px-4 mobile:pb-6',
          className,
        )}
      >
        {children}
      </div>
    </InsideTabScroll>
  );
}

/** Props of {@link SectionTitle}. */
export interface SectionTitleProps {
  /** Heading text. */
  children: ReactNode;
  /** Id, for a section's `aria-labelledby`. */
  id?: string;
  /** Extra content on the right (a saving indicator). */
  end?: ReactNode;
  /** The tab's first heading: 8px above instead of 20px. */
  first?: boolean;
}

/**
 * Heading of a group of settings rows: 15px 600, 20px above (8px for the
 * first group of a tab).
 *
 * @param props - Text, id, trailing content and position.
 * @returns The heading.
 */
export function SectionTitle({ children, id, end, first = false }: SectionTitleProps) {
  return (
    <div className={cx('flex items-center gap-2', first ? 'pt-2' : 'pt-5')}>
      <h3 id={id} className="m-0 text-[15px]/5 font-semibold">
        {children}
      </h3>
      {end}
    </div>
  );
}

/** Props of {@link FieldMessage}. */
export interface FieldMessageProps {
  /** The message. */
  children: ReactNode;
  /** `error` (red, announced) or `note` (ink-3). */
  tone?: 'error' | 'note' | 'warning';
  /** Id, for the field's `aria-describedby`. */
  id?: string;
  /** Extra classes. */
  className?: string;
}

/**
 * A message under a field or a row: an error (red, `role="alert"`), a
 * warning (orange) or a note (ink-3).
 *
 * @param props - Message, tone, id and classes.
 * @returns The paragraph.
 */
export function FieldMessage({ children, tone = 'error', id, className }: FieldMessageProps) {
  return (
    <p
      id={id}
      role={tone === 'error' ? 'alert' : undefined}
      className={cx(
        'm-0 text-meta',
        tone === 'error' ? 'text-red' : tone === 'warning' ? 'text-orange' : 'text-ink-3',
        className,
      )}
    >
      {children}
    </p>
  );
}
