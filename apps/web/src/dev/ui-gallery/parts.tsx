import type { ReactNode } from 'react';
import { cx } from '../../ui/cx';

/** Props of {@link GallerySection}. */
export interface GallerySectionProps {
  /** Section name, 13px 500 ink-3. */
  title: string;
  /** Note on the right of the title, 12px ink-3. */
  note?: string;
  /** Gap between children in pixels: 10 or 14 like the foundations sheet. */
  gap?: 10 | 14;
  /** Content. */
  children: ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * A panel-coloured card of the gallery, like the sections of V2Foundations.html.
 *
 * @param props - Title, note, gap, content.
 * @returns The section.
 */
export function GallerySection({
  title,
  note,
  gap = 14,
  children,
  className,
}: GallerySectionProps) {
  return (
    <section
      aria-label={title}
      className={cx(
        'flex min-w-0 flex-col rounded-panel border border-line bg-panel px-5 pt-[18px] pb-5',
        gap === 14 ? 'gap-3.5' : 'gap-2.5',
        className,
      )}
    >
      <div className="flex items-baseline gap-2">
        <h2 className="m-0 text-secondary font-medium text-ink-3">{title}</h2>
        {note !== undefined && <span className="ml-auto text-meta text-ink-3">{note}</span>}
      </div>
      {children}
    </section>
  );
}

/** Props of {@link Specimen}. */
export interface SpecimenProps {
  /** Caption above the sample, 12px ink-3. */
  label: string;
  /** The sample. */
  children: ReactNode;
  /** Extra classes (for example a grid span). */
  className?: string;
  /** Let the sample row wrap and grow instead of a fixed 40px row. */
  wrap?: boolean;
}

/**
 * One captioned sample in a controls grid.
 *
 * @param props - Caption, sample, layout.
 * @returns The specimen.
 */
export function Specimen({ label, children, className, wrap = false }: SpecimenProps) {
  return (
    <div className={cx('flex min-w-0 flex-col gap-2', className)}>
      <span className="text-meta text-ink-3">{label}</span>
      <div className={cx('flex min-w-0 items-center gap-3', wrap ? 'flex-wrap gap-y-2' : 'h-10')}>
        {children}
      </div>
    </div>
  );
}
