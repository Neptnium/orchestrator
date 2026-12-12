import {
  joinWorkspacePath,
  type WorkspaceEntry,
  type WorkspaceListing,
  type WorkspacePath,
} from '@app/protocol';

/*
 * The files tree as rows: a pure fold of the directory listings loaded so
 * far, the expanded folders and the filter. The tree view renders the rows
 * as a flat ARIA tree (levels, positions) and moves the keyboard focus
 * through them with the helpers below.
 */

/** What is known about one directory's listing. */
export type DirectoryState =
  | { status: 'loading' }
  | { status: 'error'; error: unknown }
  | { status: 'ready'; listing: WorkspaceListing };

/**
 * Reads what is known about a directory.
 *
 * @param path - Directory, `''` for the root.
 * @returns Its state, or undefined when it was never requested.
 */
export type DirectoryLookup = (path: WorkspacePath) => DirectoryState | undefined;

/** Fields every row has. */
interface RowBase {
  /** Stable key: the entry's path, or the directory's path and the row kind. */
  key: string;
  /** Nesting depth: 0 for the root's entries. */
  depth: number;
  /** Directory the row belongs to (`''` for the root's). */
  parent: WorkspacePath;
}

/** A file or directory. */
export interface EntryRow extends RowBase {
  kind: 'entry';
  /** Workspace path of the entry. */
  path: WorkspacePath;
  /** The entry as listed. */
  entry: WorkspaceEntry;
  /** True for a directory (it can be expanded). */
  isDirectory: boolean;
  /** Whether its children are shown. */
  expanded: boolean;
  /** Position among the shown entries of its directory, from 1 (`aria-posinset`). */
  position: number;
  /** Number of shown entries in its directory (`aria-setsize`). */
  setSize: number;
}

/** What a directory shows instead of (or after) its entries. */
export type StatusRow = RowBase &
  (
    | { kind: 'loading' }
    | { kind: 'error'; error: unknown }
    | { kind: 'empty' }
    | { kind: 'truncated'; shown: number }
  );

/** One row of the tree. */
export type TreeRow = EntryRow | StatusRow;

/** Input of {@link buildTreeRows}. */
export interface TreeInput {
  /** What is known about each directory. */
  lookup: DirectoryLookup;
  /** Paths of the expanded directories. */
  expanded: ReadonlySet<string>;
  /** Filter text; blank shows everything. */
  filter: string;
}

/** Output of {@link buildTreeRows}. */
export interface TreeRows {
  /** The rows, in display order. */
  rows: TreeRow[];
  /** While filtering: how many loaded entries match. Null without a filter. */
  matches: number | null;
}

/**
 * Normalises a filter for matching.
 *
 * @param filter - Text as typed.
 * @returns Trimmed, lower case.
 */
export function normalizeFilter(filter: string): string {
  return filter.trim().toLowerCase();
}

/**
 * Folds the loaded listings into rows.
 *
 * @remarks
 * Without a filter: the root's entries, and below each expanded directory its
 * entries, or a loading, error or empty row; a cut listing ends with a
 * truncated row. With a filter: only loaded entries whose path contains the
 * filter (case-insensitive), with the directories leading to them, shown
 * expanded whatever their saved state. The filter never loads a directory.
 *
 * @param input - Listings, expanded directories and filter.
 * @returns The rows and the match count. No rows until the root is loaded.
 */
export function buildTreeRows({ lookup, expanded, filter }: TreeInput): TreeRows {
  const query = normalizeFilter(filter);
  const filtering = query !== '';
  const rows: TreeRow[] = [];
  const matchMemo = new Map<string, boolean>();
  let matches = 0;

  const listingOf = (path: WorkspacePath): WorkspaceListing | undefined => {
    const state = lookup(path);
    return state?.status === 'ready' ? state.listing : undefined;
  };
  const matchesPath = (path: WorkspacePath): boolean => path.toLowerCase().includes(query);
  // Whether a loaded directory holds a matching entry, at any depth.
  const holdsMatch = (directory: WorkspacePath): boolean => {
    const known = matchMemo.get(directory);
    if (known !== undefined) return known;
    matchMemo.set(directory, false);
    const listing = listingOf(directory);
    const found =
      listing?.entries.some((entry) => {
        const path = joinWorkspacePath(directory, entry.name);
        return matchesPath(path) || (entry.type === 'directory' && holdsMatch(path));
      }) ?? false;
    matchMemo.set(directory, found);
    return found;
  };

  const visit = (directory: WorkspacePath, depth: number): void => {
    const base = { depth, parent: directory };
    const state = lookup(directory);
    if (state === undefined || state.status === 'loading') {
      rows.push({ ...base, kind: 'loading', key: `${directory}\0loading` });
      return;
    }
    if (state.status === 'error') {
      rows.push({ ...base, kind: 'error', key: `${directory}\0error`, error: state.error });
      return;
    }
    const { entries, truncated } = state.listing;
    const shown = filtering
      ? entries.filter((entry) => {
          const path = joinWorkspacePath(directory, entry.name);
          return matchesPath(path) || (entry.type === 'directory' && holdsMatch(path));
        })
      : entries;
    if (!filtering && shown.length === 0) {
      rows.push({ ...base, kind: 'empty', key: `${directory}\0empty` });
    }
    shown.forEach((entry, index) => {
      const path = joinWorkspacePath(directory, entry.name);
      const isDirectory = entry.type === 'directory';
      if (filtering && matchesPath(path)) matches += 1;
      let open = false;
      if (isDirectory) {
        open =
          filtering && lookup(path)?.status === 'ready' ? holdsMatch(path) : expanded.has(path);
      }
      rows.push({
        ...base,
        kind: 'entry',
        key: path,
        path,
        entry,
        isDirectory,
        expanded: open,
        position: index + 1,
        setSize: shown.length,
      });
      if (open) visit(path, depth + 1);
    });
    if (truncated) {
      rows.push({
        ...base,
        kind: 'truncated',
        key: `${directory}\0truncated`,
        shown: entries.length,
      });
    }
  };

  if (listingOf('') === undefined) return { rows, matches: filtering ? 0 : null };
  visit('', 0);
  return { rows, matches: filtering ? matches : null };
}

/**
 * Index of the row of a directory (the target of ArrowLeft on a child).
 *
 * @param rows - The rows.
 * @param path - Directory path.
 * @returns Its index, or -1 for the root (which has no row) or a missing one.
 */
export function directoryRowIndex(rows: readonly TreeRow[], path: WorkspacePath): number {
  if (path === '') return -1;
  return rows.findIndex((row) => row.kind === 'entry' && row.path === path);
}

/**
 * Finds the next entry whose name starts with the typed text (type-ahead),
 * after the current row and wrapping around.
 *
 * @remarks
 * A repeated single character cycles through the entries starting with it;
 * a longer text first checks the current row, so typing on keeps the match.
 *
 * @param rows - The rows.
 * @param from - Index of the focused row.
 * @param text - Characters typed so far.
 * @returns The index of the match, or -1.
 */
export function typeAheadIndex(rows: readonly TreeRow[], from: number, text: string): number {
  const typed = text.toLowerCase();
  if (typed === '' || rows.length === 0) return -1;
  const repeated = /^(.)\1*$/su.test(typed);
  const needle = repeated ? typed.charAt(0) : typed;
  const start = repeated ? from + 1 : from;
  for (let step = 0; step < rows.length; step += 1) {
    const index = (((start + step) % rows.length) + rows.length) % rows.length;
    const row = rows[index];
    if (row?.kind === 'entry' && row.entry.name.toLowerCase().startsWith(needle)) return index;
  }
  return -1;
}
