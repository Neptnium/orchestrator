import { useId, useState, type ReactNode } from 'react';
import { cx } from '../../../../ui/cx';
import { SectionHeader } from '../../../../ui/SectionHeader';

/** Props of {@link PanelSection}. */
export interface PanelSectionProps {
  /** Title, also the section's accessible name. */
  title: string;
  /** Space between the header and the body: 12px (pull request) or 4px (rows). */
  gap?: 'rows' | 'blocks';
  /** Content. */
  children: ReactNode;
}

/**
 * A side panel section of SPEC.md "Side panel sections": a 15px ink-2 header
 * with a chevron that folds the section.
 *
 * @param props - Title, spacing and content.
 * @returns The section.
 */
export function PanelSection({ title, gap = 'blocks', children }: PanelSectionProps) {
  const [open, setOpen] = useState(true);
  const bodyId = useId();
  return (
    <section
      aria-label={title}
      className={cx('flex flex-col', open && (gap === 'rows' ? 'gap-1' : 'gap-3'))}
    >
      <SectionHeader
        title={title}
        level={2}
        expanded={open}
        controlsId={bodyId}
        onToggle={() => {
          setOpen(!open);
        }}
        // 28px headers (V2WorkerInfo.html), 40px touch targets on phones.
        className="[&_button]:min-h-7 mobile:[&_button]:min-h-10"
      />
      <div id={bodyId} hidden={!open} className={cx('flex flex-col', gap === 'blocks' && 'gap-3')}>
        {children}
      </div>
    </section>
  );
}
