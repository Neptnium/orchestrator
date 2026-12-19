import { useRef, type KeyboardEvent } from 'react';
import { cx } from './cx';

/** One segment of a {@link SegmentedControl}. */
export interface SegmentedOption<T extends string> {
  /** Value reported to `onChange`. */
  value: T;
  /** Visible text. */
  label: string;
  /** Id of the panel this segment shows, for `aria-controls`. */
  panelId?: string;
}

/** Props of {@link SegmentedControl}. */
export interface SegmentedControlProps<T extends string> {
  /** Accessible name of the group (for example "Scripts"). */
  label: string;
  /** Segments, in order. */
  options: readonly SegmentedOption<T>[];
  /** Selected value. */
  value: T;
  /** Called with the newly selected value. */
  onChange: (value: T) => void;
  /**
   * `tabs` (default) when the segments switch the view below (`tablist` and
   * `tab`, with `aria-controls`); `radio` when they pick one value of a
   * setting (`radiogroup` and `radio`, checked with `aria-checked`).
   */
  semantics?: 'tabs' | 'radio';
  /** Extra classes on the track. */
  className?: string;
}

/**
 * Index reached from `index` by a navigation key, or null for other keys.
 *
 * @param key - `KeyboardEvent.key`.
 * @param index - Current index.
 * @param count - Number of segments.
 * @returns The new index (wrapping), or null.
 */
function nextIndex(key: string, index: number, count: number): number | null {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (index + 1) % count;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/**
 * Segmented control of SPEC.md (Setup | Cleanup), with tab semantics: one tab
 * stop, arrow keys, Home and End move the selection (it follows focus).
 *
 * @param props - Accessible name, segments, value and change handler.
 * @returns The control.
 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
  semantics = 'tabs',
}: SegmentedControlProps<T>) {
  const radio = semantics === 'radio';
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = options.findIndex((option) => option.value === value);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const target = nextIndex(event.key, index, options.length);
    const option = target === null ? undefined : options[target];
    if (target === null || option === undefined) return;
    event.preventDefault();
    buttons.current[target]?.focus();
    if (option.value !== value) onChange(option.value);
  };

  return (
    <div
      role={radio ? 'radiogroup' : 'tablist'}
      aria-label={label}
      className={cx(
        'inline-flex gap-0.5 rounded-lg border border-line bg-field p-[3px]',
        className,
      )}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        // When no option matches, the first one keeps the tab stop.
        const tabStop = selected || (selectedIndex === -1 && index === 0);
        return (
          <button
            key={option.value}
            ref={(node) => {
              buttons.current[index] = node;
            }}
            type="button"
            role={radio ? 'radio' : 'tab'}
            aria-selected={radio ? undefined : selected}
            aria-checked={radio ? selected : undefined}
            aria-controls={radio ? undefined : option.panelId}
            tabIndex={tabStop ? 0 : -1}
            onClick={() => {
              if (!selected) onChange(option.value);
            }}
            onKeyDown={(event) => {
              onKeyDown(event, index);
            }}
            className={cx(
              'h-control-sm rounded-[calc(var(--radius-lg)-3px)] border-0 px-3 text-control whitespace-nowrap transition-colors duration-fast ease-out motion-reduce:transition-none',
              selected
                ? 'bg-surface-3 font-medium text-ink shadow-raised'
                : 'bg-transparent text-ink-2 hover:bg-hover hover:text-ink',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
