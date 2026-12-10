import type { ReactNode } from 'react';

/** Props of {@link Disclosure}. */
export interface DisclosureProps {
  /** Always-visible summary line. */
  summary: ReactNode;
  /** Content shown when expanded. */
  children: ReactNode;
  /** Expands the content (for example a failed tool output). */
  open?: boolean;
  /** Extra classes of the `details` element. */
  className?: string;
}

/**
 * Native `details`/`summary` pair with a rotating arrow and a 40 px summary.
 *
 * @param props - Summary, content, open flag and classes.
 * @returns The disclosure.
 */
export function Disclosure({ summary, children, open, className = '' }: DisclosureProps) {
  return (
    <details open={open === true || undefined} className={`group ${className}`}>
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 rounded text-xs font-medium text-zinc-600 select-none focus-visible:outline-2 focus-visible:outline-sky-500 dark:text-zinc-400 [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90">
          ▸
        </span>
        {summary}
      </summary>
      {children}
    </details>
  );
}
