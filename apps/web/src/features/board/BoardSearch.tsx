import { useEffect, useRef } from 'react';
import { cx } from '../../ui/cx';
import { IconButton } from '../../ui/IconButton';
import { SearchField } from '../../ui/SearchField';

/** Accessible name and placeholder of the board's search field (SPEC.md "Top bar"). */
export const BOARD_SEARCH_LABEL = 'Search through board';

/**
 * Tells whether a key press lands in a text control, where `/` is typed.
 *
 * @param target - The event target.
 * @returns True for inputs, text areas, selects and editable content.
 */
function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** Props of {@link BoardSearch}. */
export interface BoardSearchProps {
  /** The query. */
  value: string;
  /** Called on every change (typing, clearing). */
  onChange: (value: string) => void;
  /** Sentence for screen readers about the matches ("3 of 9 sessions match"), or "". */
  summary: string;
}

/**
 * The search field of the board's top bar: filters the cards as the user
 * types, a clear button while it holds text, Escape clears it, and `/`
 * anywhere on the page (outside text fields and dialogs) focuses it.
 *
 * @param props - Query, change handler and match summary.
 * @returns The field, its clear button and a polite status with the matches.
 */
export function BoardSearch({ value, onChange, summary }: BoardSearchProps) {
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== '/' || event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey || isTextEntry(event.target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  return (
    <div className="relative ml-auto min-w-0 max-w-[280px] flex-1">
      <SearchField
        ref={input}
        label={BOARD_SEARCH_LABEL}
        placeholder={BOARD_SEARCH_LABEL}
        aria-keyshortcuts="/"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && value !== '') {
            event.preventDefault();
            onChange('');
          }
        }}
        className={cx(
          'w-full! [&_input::-webkit-search-cancel-button]:appearance-none',
          value !== '' && 'pr-8!',
        )}
      />
      {value !== '' && (
        // IconButton is `relative` itself: a wrapper places it over the field's right end.
        <span className="absolute top-1/2 right-1.5 flex -translate-y-1/2">
          <IconButton
            icon="x"
            label="Clear search"
            size={24}
            iconSize={14}
            muted
            onClick={() => {
              onChange('');
              input.current?.focus();
            }}
          />
        </span>
      )}
      <p role="status" className="sr-only">
        {summary}
      </p>
    </div>
  );
}
