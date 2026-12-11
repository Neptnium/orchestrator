import type { ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

/**
 * Look of a {@link Chip}: `code` is the inline code chip (mono 13px code ink
 * on blue 10%), `file` the same with a 12px file icon and ellipsis, `neutral`
 * a surface-2 chip (radius 6) for labels (13px ink-2, derived).
 */
export type ChipVariant = 'code' | 'file' | 'neutral';

/** Classes of each variant. */
const VARIANT_CLASSES: Record<ChipVariant, string> = {
  code: 'mono inline-block rounded-chip bg-code-bg px-1.5 py-px text-mono text-code-ink',
  file: 'mono inline-flex max-w-full min-w-0 items-center gap-[5px] overflow-hidden rounded-chip bg-code-bg px-1.5 py-px text-mono text-code-ink',
  neutral:
    'inline-flex items-center gap-1.5 rounded-chip bg-surface-2 px-2 py-0.5 text-secondary whitespace-nowrap text-ink-2',
};

/** Props of {@link Chip}. */
export interface ChipProps {
  /** Look; `code` by default. */
  variant?: ChipVariant;
  /** Chip text (a path for `file`). */
  children: ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * Small radius-6 chip for inline code, file paths and labels.
 *
 * @param props - Variant and content.
 * @returns The chip.
 */
export function Chip({ variant = 'code', children, className }: ChipProps) {
  return (
    <span className={cx(VARIANT_CLASSES[variant], className)}>
      {variant === 'file' && <Icon name="file" size={12} className="flex-none" />}
      {variant === 'file' ? <span className="clip">{children}</span> : children}
    </span>
  );
}
