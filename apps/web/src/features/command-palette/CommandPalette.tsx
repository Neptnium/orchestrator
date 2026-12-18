/*
 * Adapted from agent-orchestrator's `CommandPalette` (frontend/src/renderer/
 * components/CommandPalette.tsx), Apache License 2.0,
 * https://github.com/OrchestratorInc/agent-orchestrator: grouped rows with a
 * leading icon, the title with its matches drawn heavier, the context in a
 * quieter tone and the key hints at the end, a footer of keyboard hints.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { Spinner } from '../../ui/Spinner';
import { Highlighted } from './Highlighted';
import {
  arrangeResults,
  flattenGroups,
  moveSelection,
  type PaletteEntry,
  type PaletteItem,
} from './items';
import { closeOverlay } from './overlay-state';
import { chordText, FooterHint, PaletteFooter, PaletteFrame } from './PaletteFrame';
import { usePaletteItems } from './use-palette-items';

/** Options of {@link usePaletteResults}. */
export interface PaletteResultsOptions {
  /** What the user typed. */
  query: string;
  /** Every item; the query filters and ranks them. */
  items: readonly PaletteItem[];
  /** Runs the chosen item. */
  onChoose: (item: PaletteItem) => void;
}

/**
 * Whether an event comes from an input method composing text, where Enter
 * confirms the composition instead of choosing a row.
 *
 * @param event - Keyboard event.
 * @returns True while composing.
 */
function composing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing;
}

/**
 * One row.
 *
 * @param props - The entry, whether it is selected and its handlers.
 * @returns The option.
 */
function PaletteRow({
  entry,
  id,
  selected,
  onHover,
  onChoose,
}: {
  entry: PaletteEntry;
  id: string;
  selected: boolean;
  onHover: () => void;
  onChoose: () => void;
}) {
  const { item, spans } = entry;
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      data-selected={selected}
      onPointerMove={onHover}
      onClick={onChoose}
      className={cx(
        'mx-2 flex min-h-10 cursor-pointer items-center gap-2.5 rounded-nav px-2.5 py-1 text-ui text-ink mobile:min-h-11',
        selected && 'bg-selected',
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'flex size-4 flex-none items-center justify-center',
          selected ? 'text-ink' : 'text-ink-3',
        )}
      >
        {item.leading ?? (item.icon === undefined ? null : <Icon name={item.icon} />)}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="min-w-0 truncate">
          <Highlighted text={item.title} spans={spans} />
        </span>
        {item.subtitle === undefined ? null : (
          <span className="min-w-0 flex-none truncate text-secondary text-ink-3">
            {item.subtitle}
          </span>
        )}
      </span>
      {item.shortcut === undefined ? null : (
        <span aria-hidden="true" className="flex-none text-secondary tracking-wide text-ink-3">
          {chordText(item.shortcut)}
        </span>
      )}
    </div>
  );
}

/**
 * The grouped results of a query and the selection among them. Arrow keys,
 * Home, End and Enter act through `onKeyDown`, which the search field calls;
 * the pointer moves the selection through `select`.
 *
 * @param props - Query, items and the handler of a chosen item.
 * @returns The groups, the rows in keyboard order, the selected index and the handlers.
 */
export function usePaletteResults({ query, items, onChoose }: PaletteResultsOptions) {
  const groups = useMemo(() => arrangeResults(items, query), [items, query]);
  const rows = useMemo(() => flattenGroups(groups), [groups]);
  // Once the user moves, the selection is the row's id, not its position: lists
  // that finish loading insert rows above it, and Enter must run what was chosen.
  const [selection, setSelection] = useState<{ query: string; id: string | null; index: number }>({
    query,
    id: null,
    index: 0,
  });
  // A new query forgets the old selection for good: going back to an earlier
  // string must not bring it back.
  if (selection.query !== query) setSelection({ query, id: null, index: 0 });
  const index = ((): number => {
    // A new query, or no move yet, starts at the best match.
    if (selection.query !== query || selection.id === null) return 0;
    const at = rows.findIndex((row) => row.item.id === selection.id);
    // The chosen row is gone: stay near where it was.
    return at === -1 ? Math.max(Math.min(selection.index, rows.length - 1), 0) : at;
  })();
  const select = (next: number): void => {
    setSelection({ query, id: rows[next]?.item.id ?? null, index: next });
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (composing(event)) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        select(moveSelection(index, 1, rows.length));
        break;
      case 'ArrowUp':
        event.preventDefault();
        select(moveSelection(index, -1, rows.length));
        break;
      case 'Home':
        if (rows.length > 0) {
          event.preventDefault();
          select(0);
        }
        break;
      case 'End':
        if (rows.length > 0) {
          event.preventDefault();
          select(rows.length - 1);
        }
        break;
      case 'Enter': {
        const chosen = rows[index];
        if (chosen !== undefined) {
          event.preventDefault();
          onChoose(chosen.item);
        }
        break;
      }
    }
  };
  return { groups, rows, index, select, onKeyDown };
}

/**
 * The command palette: a search field over grouped results (recent sessions,
 * actions, navigation, sessions, settings, archived sessions). Mounted only
 * while open, so the lists it reads are only polled then.
 *
 * @returns The palette.
 */
export function CommandPalette() {
  const listId = useId();
  const [query, setQuery] = useState('');
  const searching = query.trim() !== '';
  const { items, loading } = usePaletteItems(searching);
  const choose = (item: PaletteItem): void => {
    closeOverlay();
    item.run();
  };
  const { groups, rows, index, select, onKeyDown } = usePaletteResults({
    query,
    items,
    onChoose: choose,
  });
  const listRef = useRef<HTMLDivElement>(null);
  const optionId = (position: number): string => `${listId}-option-${position}`;

  useEffect(() => {
    const node = listRef.current?.querySelector(`[id="${optionId(index)}"]`);
    // jsdom has no scrollIntoView.
    if (node !== null && node !== undefined && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- optionId only reads listId.
  }, [index, rows.length]);

  let position = 0;
  const nothing = rows.length === 0;
  return (
    <PaletteFrame label="Command palette" onClose={closeOverlay}>
      <div className="flex flex-none items-center gap-2.5 border-b border-line px-4 py-3">
        <Icon name="search" className="flex-none text-ink-3" />
        <input
          type="text"
          role="combobox"
          aria-label="Search commands, projects and sessions"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={nothing ? undefined : optionId(index)}
          aria-autocomplete="list"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Search commands, projects and sessions"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          onKeyDown={onKeyDown}
          className="h-6 min-w-0 flex-1 border-0 bg-transparent text-ui text-ink caret-ink outline-none placeholder:text-ink-3 focus-visible:outline-none mobile:text-[16px]"
        />
      </div>
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label="Results"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2"
      >
        {groups.map((group) => (
          <div key={group.id} role="group" aria-label={group.label}>
            <div aria-hidden="true" className="px-4 pt-2.5 pb-1 text-meta font-medium text-ink-3">
              {group.label}
            </div>
            {group.entries.map((entry) => {
              const row = position++;
              return (
                <PaletteRow
                  key={entry.item.id}
                  entry={entry}
                  id={optionId(row)}
                  selected={row === index}
                  onHover={() => {
                    if (row !== index) select(row);
                  }}
                  onChoose={() => {
                    choose(entry.item);
                  }}
                />
              );
            })}
          </div>
        ))}
        {loading ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 px-4 py-6 text-ui text-ink-3"
          >
            <Spinner tone="idle" /> Loading…
          </div>
        ) : null}
        {nothing && !loading ? (
          <div role="status" className="px-4 py-8 text-center text-ui text-ink-3">
            <span className="block text-ink">No results</span>
            <span className="mt-1 block text-secondary">
              Try a project, a session title or a command.
            </span>
          </div>
        ) : null}
      </div>
      <PaletteFooter>
        <FooterHint keys={['↑', '↓']} label="Navigate" />
        {rows.length > 0 ? <FooterHint keys={['↵']} label="Open" /> : null}
        <FooterHint keys={['Esc']} label="Close" />
      </PaletteFooter>
    </PaletteFrame>
  );
}
