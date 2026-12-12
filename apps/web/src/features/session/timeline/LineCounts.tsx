import { cx } from '../../../ui/cx';

/** Props of {@link LineCounts}. */
export interface LineCountsProps {
  /** Lines added, or null when unknown. */
  added: number | null;
  /** Lines removed, or null when unknown. */
  removed: number | null;
  /** Extra classes. */
  className?: string;
}

/**
 * Lines added and removed, "+3 −1" in mono 13px, additions green and
 * deletions red (SPEC.md "Files changed card"). A zero count is left out,
 * except "+0" when nothing at all changed; a file without counts (binary)
 * reads "binary".
 *
 * @param props - The counts.
 * @returns The counts.
 */
export function LineCounts({ added, removed, className }: LineCountsProps) {
  if (added === null && removed === null) {
    return <span className={cx('mono flex-none text-mono text-ink-3', className)}>binary</span>;
  }
  const showAdded = (added ?? 0) > 0 || (removed ?? 0) === 0;
  return (
    <span className={cx('mono num flex flex-none gap-2 text-mono', className)}>
      {showAdded && (
        <span className="text-green">
          <span className="sr-only">added </span>+{added ?? 0}
        </span>
      )}
      {(removed ?? 0) > 0 && (
        <span className="text-red">
          <span className="sr-only">removed </span>−{removed}
        </span>
      )}
    </span>
  );
}
