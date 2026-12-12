import type { WorkspacePath } from '@app/protocol';
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import { Spinner } from '../../../../ui/Spinner';
import { TONE_BG_CLASS, TONE_TEXT_CLASS } from '../../../../ui/tone';
import { fileGlyph, gitMark } from './file-kinds';
import { directoryRowIndex, typeAheadIndex, type EntryRow, type TreeRow } from './tree-model';
import { describeWorkspaceError } from './workspace-errors';

/** Pause after which type-ahead starts a new search, in milliseconds. */
const TYPE_AHEAD_RESET_MS = 600;

/** Indent of the root's rows, in pixels (V2WorkerFiles.html: 8px). */
const ROW_INDENT = 8;

/** Extra indent per level, in pixels (V2WorkerFiles.html: 24px at depth 1). */
const LEVEL_INDENT = 16;

/** Classes every row shares: 28px (40px on phones), radius 6, 14px. */
const ROW_CLASSES =
  'flex h-7 w-full flex-none items-center gap-1.5 rounded-chip pr-2.5 text-ui outline-offset-[-2px] select-none mobile:h-10';

/** Props of {@link FileTree}. */
export interface FileTreeProps {
  /** Element id (the filter field moves focus here with ArrowDown). */
  id: string;
  /** Rows from `buildTreeRows`. */
  rows: readonly TreeRow[];
  /** File highlighted as the last one opened. */
  selected: WorkspacePath | null;
  /** Focuses the active row when mounted (back from the preview). */
  focusOnMount: boolean;
  /** Expands or collapses a directory. */
  onToggle: (path: WorkspacePath, expanded: boolean) => void;
  /** Opens a file in the preview. */
  onOpen: (path: WorkspacePath) => void;
  /** Loads a directory again after an error. */
  onRetry: (directory: WorkspacePath) => void;
}

/**
 * Finds the row to keep focusable: the active key's, else the nearest shown
 * ancestor's (its folder was collapsed or filtered away), else the first.
 *
 * @param rows - The rows.
 * @param key - Key of the active row, or null.
 * @returns Its index (0 when there are rows but no match).
 */
function resolveActive(rows: readonly TreeRow[], key: string | null): number {
  if (key === null) return 0;
  const exact = rows.findIndex((row) => row.key === key);
  if (exact !== -1) return exact;
  let path = key.split('\0')[0] ?? '';
  while (path !== '') {
    const found = directoryRowIndex(rows, path);
    if (found !== -1) return found;
    const slash = path.lastIndexOf('/');
    path = slash === -1 ? '' : path.slice(0, slash);
  }
  return 0;
}

/**
 * The leading glyph of a file (V2WorkerFiles.html): blue "M↓" for Markdown,
 * a 7px dot in the kind's hue, or the file icon.
 *
 * @param props - File name.
 * @returns The 16px glyph.
 */
function FileGlyphView({ name }: { name: string }) {
  const glyph = fileGlyph(name);
  if (glyph.kind === 'markdown') {
    return (
      <span
        aria-hidden="true"
        className="w-4 flex-none text-center text-[9.5px]/4 font-bold tracking-[-0.02em] text-blue"
      >
        M↓
      </span>
    );
  }
  if (glyph.kind === 'dot') {
    return (
      <span aria-hidden="true" className="inline-flex size-4 flex-none items-center justify-center">
        <span className={cx('size-[7px] rounded-full', TONE_BG_CLASS[glyph.tone])} />
      </span>
    );
  }
  return <Icon name="file" size={14} className="mx-px flex-none text-ink-3" />;
}

/**
 * Accessible name of an entry row: its name and what the marks say.
 *
 * @param row - The row.
 * @returns "README.md, modified", "infra", ".venv, ignored".
 */
function entryLabel(row: EntryRow): string {
  const parts = [row.entry.name];
  const mark = row.isDirectory ? null : gitMark(row.entry.git);
  if (mark !== null) parts.push(mark.label.toLowerCase());
  if (row.entry.git === 'ignored') parts.push('ignored');
  if (row.entry.type === 'symlink') parts.push('symbolic link');
  return parts.join(', ');
}

/**
 * The workspace tree of V2WorkerFiles.html as an ARIA tree: one focusable
 * row at a time (roving tabindex); arrows move, ArrowRight / ArrowLeft open,
 * close and go to the parent, Home / End jump, Enter or Space opens, and
 * typing jumps to the next name starting with the typed letters.
 *
 * @param props - See {@link FileTreeProps}.
 * @returns The tree.
 */
export function FileTree({
  id,
  rows,
  selected,
  focusOnMount,
  onToggle,
  onOpen,
  onRetry,
}: FileTreeProps) {
  const treeRef = useRef<HTMLDivElement>(null);
  const typed = useRef<{ text: string; timer: ReturnType<typeof setTimeout> | undefined }>({
    text: '',
    timer: undefined,
  });
  const [activeKey, setActiveKey] = useState<string | null>(selected);
  const activeIndex = resolveActive(rows, activeKey);

  const focusRow = (index: number): void => {
    const row = rows[index];
    if (row === undefined) return;
    setActiveKey(row.key);
    const element = treeRef.current?.children[index];
    if (element instanceof HTMLElement) element.focus();
  };

  const focusInitial = useEffectEvent(() => {
    // The row's focus handler makes it the active one.
    const element = treeRef.current?.children[activeIndex];
    if (focusOnMount && element instanceof HTMLElement) element.focus();
  });
  useEffect(() => {
    focusInitial();
  }, []);
  useEffect(
    () => () => {
      clearTimeout(typed.current.timer);
    },
    [],
  );

  // Key of the row that has focus, kept when the row is removed under it.
  const focusedKey = useRef<string | null>(null);
  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && treeRef.current?.contains(next) === true) return;
    if (next !== null) {
      focusedKey.current = null;
      return;
    }
    // No new target: a press on the page (the row is still there), or the
    // row was removed. Only the latter keeps the key.
    const { target } = event;
    queueMicrotask(() => {
      if (target.isConnected) focusedKey.current = null;
    });
  };
  // A refresh can replace the focused row (an error row by a loading row, a
  // loading row by the entries): focus then falls on the page and the keys
  // leave the tree. Give it to the row that takes its place, unless the
  // user has moved focus elsewhere meanwhile.
  useLayoutEffect(() => {
    const key = focusedKey.current;
    const tree = treeRef.current;
    if (key === null || tree === null || rows.some((row) => row.key === key)) return;
    const current = document.activeElement;
    if (current !== null && current !== document.body) {
      if (!tree.contains(current)) focusedKey.current = null;
      return;
    }
    const element = tree.children[activeIndex];
    if (element instanceof HTMLElement) element.focus();
  });

  const activate = (row: TreeRow): void => {
    if (row.kind === 'error') {
      onRetry(row.parent);
      return;
    }
    if (row.kind !== 'entry') return;
    if (row.isDirectory) onToggle(row.path, !row.expanded);
    else if (row.entry.type !== 'other') onOpen(row.path);
  };

  const typeAhead = (char: string, index: number): void => {
    const state = typed.current;
    clearTimeout(state.timer);
    state.text += char;
    state.timer = setTimeout(() => {
      state.text = '';
    }, TYPE_AHEAD_RESET_MS);
    const found = typeAheadIndex(rows, index, state.text);
    if (found !== -1) focusRow(found);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const children = Array.from(treeRef.current?.children ?? []);
    const targetIndex = children.indexOf(event.target as Element);
    const index = targetIndex === -1 ? activeIndex : targetIndex;
    const row = rows[index];
    if (row === undefined || event.ctrlKey || event.metaKey || event.altKey) return;
    const { key } = event;
    if (key === 'ArrowDown') focusRow(Math.min(index + 1, rows.length - 1));
    else if (key === 'ArrowUp') focusRow(Math.max(index - 1, 0));
    else if (key === 'Home') focusRow(0);
    else if (key === 'End') focusRow(rows.length - 1);
    else if (key === 'ArrowRight') {
      if (row.kind !== 'entry' || !row.isDirectory) return;
      if (!row.expanded) onToggle(row.path, true);
      else if ((rows[index + 1]?.depth ?? -1) > row.depth) focusRow(index + 1);
    } else if (key === 'ArrowLeft') {
      if (row.kind === 'entry' && row.isDirectory && row.expanded) onToggle(row.path, false);
      else {
        const parent = directoryRowIndex(rows, row.parent);
        if (parent !== -1) focusRow(parent);
      }
    } else if (key === 'Enter' || (key === ' ' && typed.current.text === '')) activate(row);
    else if (key.length === 1 && key.trim() !== '') typeAhead(key, index);
    else if (key === ' ') typeAhead(key, index);
    else return;
    event.preventDefault();
  };

  return (
    <div
      ref={treeRef}
      id={id}
      role="tree"
      aria-label="Workspace files"
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      className="flex min-h-0 flex-1 flex-col gap-px overflow-auto px-2.5 py-3"
    >
      {rows.map((row, index) => {
        const common = {
          role: 'treeitem',
          'aria-level': row.depth + 1,
          tabIndex: index === activeIndex ? 0 : -1,
          style: { paddingLeft: ROW_INDENT + row.depth * LEVEL_INDENT },
          onFocus: () => {
            focusedKey.current = row.key;
            setActiveKey(row.key);
          },
          onClick: () => {
            setActiveKey(row.key);
            activate(row);
          },
        } as const;
        if (row.kind === 'loading') {
          return (
            <div
              key={row.key}
              {...common}
              aria-busy="true"
              className={cx(ROW_CLASSES, 'text-ink-3')}
            >
              <span className="w-3.5 flex-none" />
              <Spinner tone="idle" size={12} className="mx-0.5" />
              <span className="text-secondary">Loading…</span>
            </div>
          );
        }
        if (row.kind === 'error') {
          const problem = describeWorkspaceError(row.error, 'folder');
          const retry = problem.retry ? ' Press Enter to retry.' : '';
          return (
            <div
              key={row.key}
              {...common}
              aria-label={`${problem.title}. ${problem.description}${retry}`}
              title={problem.description}
              className={cx(ROW_CLASSES, 'hov cursor-pointer text-ink-2')}
            >
              <span className="w-3.5 flex-none" />
              <Icon name="info" size={14} className="mx-px flex-none text-red" />
              <span className="clip min-w-0 flex-1 text-secondary">{problem.title}</span>
              {problem.retry && <span className="flex-none text-secondary text-link">Retry</span>}
            </div>
          );
        }
        if (row.kind === 'empty' || row.kind === 'truncated') {
          return (
            <div key={row.key} {...common} className={cx(ROW_CLASSES, 'text-ink-3')}>
              <span className="w-3.5 flex-none" />
              <span className="clip min-w-0 flex-1 pl-0.5 text-secondary">
                {row.kind === 'empty'
                  ? 'Empty folder'
                  : `Showing the first ${row.shown.toLocaleString('en')} entries`}
              </span>
            </div>
          );
        }
        const { entry } = row;
        // As in the mockup, only files carry a letter; ignored folders are dimmed.
        const mark = row.isDirectory ? null : gitMark(entry.git);
        const isSelected = !row.isDirectory && row.path === selected;
        return (
          <div
            key={row.key}
            {...common}
            aria-label={entryLabel(row)}
            aria-expanded={row.isDirectory ? row.expanded : undefined}
            aria-selected={row.isDirectory ? undefined : isSelected}
            aria-setsize={row.setSize}
            aria-posinset={row.position}
            aria-disabled={entry.type === 'other' ? true : undefined}
            title={row.path}
            className={cx(
              ROW_CLASSES,
              'hov cursor-pointer',
              isSelected
                ? 'bg-selected text-ink'
                : entry.git === 'ignored' || entry.type === 'other'
                  ? 'text-ink-3'
                  : mark !== null
                    ? 'text-ink'
                    : 'text-ink-2',
            )}
          >
            {row.isDirectory ? (
              <Icon
                name={row.expanded ? 'chevron-down' : 'chevron-right'}
                size={12}
                className="mx-px flex-none text-ink-3"
              />
            ) : (
              <span className="w-3.5 flex-none" />
            )}
            {row.isDirectory ? (
              <Icon name="folder" className="flex-none text-ink-3" />
            ) : (
              <FileGlyphView name={entry.name} />
            )}
            <span className="clip min-w-0 flex-1 pl-0.5">{entry.name}</span>
            {entry.type === 'symlink' && (
              <Icon name="arrow-right" size={12} className="flex-none text-ink-3" />
            )}
            {mark !== null && (
              <span
                aria-hidden="true"
                title={mark.label}
                className={cx('mono flex-none text-meta font-medium', TONE_TEXT_CLASS[mark.tone])}
              >
                {mark.letter}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
