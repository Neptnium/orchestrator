import { cx } from './cx';

/** The nine cells of the 3 × 3 dot grid. */
const CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

/** Props of {@link ThinkingIndicator}. */
export interface ThinkingIndicatorProps {
  /** Text after the dot grid; "Thinking" by default. */
  label?: string;
  /** Elapsed time, shown in ink-3 after a middle dot (for example "7m"). */
  elapsed?: string;
  /** Extra classes. */
  className?: string;
}

/**
 * Thinking indicator of SPEC.md: a blinking 3 × 3 dot grid, the label and the
 * elapsed time, at chat size (15px). A polite live region, so screen readers
 * hear when the agent starts thinking.
 *
 * @param props - Label, elapsed time.
 * @returns The indicator.
 */
export function ThinkingIndicator({
  label = 'Thinking',
  elapsed,
  className,
}: ThinkingIndicatorProps) {
  return (
    <div
      role="status"
      className={cx('flex items-center gap-2.5 text-[15px] text-ink-2', className)}
    >
      <span className="think grid grid-cols-[repeat(3,4px)] gap-0.5" aria-hidden="true">
        {CELLS.map((cell) => (
          <i key={cell} className="block size-1 rounded-[1px] bg-ink-2" />
        ))}
      </span>
      <span>{label}</span>
      {elapsed !== undefined && <span className="text-ink-3">· {elapsed}</span>}
    </div>
  );
}
