import type { WorkspacePath } from '@app/protocol';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

/*
 * What the files panel shows for each session: the filter text, the file
 * open in the preview and the expanded folders. Shared by the panel and its
 * toolbar (the filter field lives in the top bar), kept while the panel is
 * closed or switched, in memory. The expanded folders also survive reloads
 * (`localStorage`, one entry for the most recent sessions): a view
 * preference, never workspace data.
 */

/** The view of one session's files. */
export interface FilesViewState {
  /** Whether the panel shows the file tree or workspace review. */
  mode: 'tree' | 'changes';
  /** Filter text, as typed. */
  filter: string;
  /** File shown in the preview, or null for the tree. */
  openFile: WorkspacePath | null;
  /** Requested source line. A new reference scrolls again when the same chip is clicked. */
  lineTarget: { line: number } | null;
  /** Last file opened: highlighted in the tree, where focus returns from the preview. */
  selected: WorkspacePath | null;
  /** Paths of the expanded directories. */
  expanded: ReadonlySet<string>;
}

/** `localStorage` key of the expanded folders. */
export const EXPANDED_STORAGE_KEY = 'files.expanded';

/** Sessions whose expanded folders are kept (the most recently changed). */
const KEPT_SESSIONS = 30;

/** Expanded folders kept per session. */
const KEPT_PATHS = 500;

/** Stored form: expanded paths and when they changed, by session id (a `Map`: ids come from the URL). */
type StoredExpanded = Map<string, { paths: string[]; at: number }>;

/** Views by session id. */
const views = new Map<string, FilesViewState>();

/** Called whenever a view changes. */
const listeners = new Set<() => void>();

/**
 * Reads the stored expanded folders.
 *
 * @returns Every session's entry; empty when absent, unreadable or blocked.
 */
function readStored(): StoredExpanded {
  try {
    const raw = window.localStorage.getItem(EXPANDED_STORAGE_KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    const stored: StoredExpanded = new Map();
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return stored;
    for (const [sessionId, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { paths, at } = entry as { paths?: unknown; at?: unknown };
      if (!Array.isArray(paths) || typeof at !== 'number') continue;
      stored.set(sessionId, { paths: paths.filter((p): p is string => typeof p === 'string'), at });
    }
    return stored;
  } catch {
    return new Map();
  }
}

/**
 * Stores a session's expanded folders, dropping the oldest sessions beyond
 * {@link KEPT_SESSIONS}. Failures (private mode, quota) are ignored.
 *
 * @param sessionId - Session id.
 * @param expanded - Its expanded folders.
 */
function writeStored(sessionId: string, expanded: ReadonlySet<string>): void {
  const stored = readStored();
  stored.set(sessionId, { paths: [...expanded].slice(0, KEPT_PATHS), at: Date.now() });
  const kept = [...stored].sort(([, a], [, b]) => b.at - a.at).slice(0, KEPT_SESSIONS);
  try {
    window.localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // The folders stay expanded for this page only.
  }
}

/**
 * The current view of a session, created from storage the first time.
 *
 * @param sessionId - Session id.
 * @returns The view (the same object until it changes).
 */
function viewOf(sessionId: string): FilesViewState {
  let view = views.get(sessionId);
  if (view === undefined) {
    view = {
      mode: 'tree',
      filter: '',
      openFile: null,
      lineTarget: null,
      selected: null,
      expanded: new Set(readStored().get(sessionId)?.paths ?? []),
    };
    views.set(sessionId, view);
  }
  return view;
}

/**
 * Replaces part of a session's view and notifies the subscribers.
 *
 * @param sessionId - Session id.
 * @param patch - Fields to change.
 */
function update(sessionId: string, patch: Partial<FilesViewState>): void {
  const next = { ...viewOf(sessionId), ...patch };
  views.set(sessionId, next);
  if (patch.expanded !== undefined) writeStored(sessionId, patch.expanded);
  for (const listener of [...listeners]) listener();
}

/**
 * Subscribes to view changes (for `useSyncExternalStore`).
 *
 * @param listener - Called after each change.
 * @returns A function that unsubscribes.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes of a session's files view. */
export interface FilesViewActions {
  /** Switches between workspace browsing and review. */
  setMode: (mode: FilesViewState['mode']) => void;
  /** Sets the filter text (and goes back to the tree, where the results are). */
  setFilter: (filter: string) => void;
  /** Opens a file in the preview, or goes back to the tree with null. */
  openFile: (path: WorkspacePath | null, line?: number) => void;
  /** Expands or collapses a directory. */
  setExpanded: (path: WorkspacePath, expanded: boolean) => void;
}

/**
 * The files view of a session and its actions.
 *
 * @param sessionId - Session id.
 * @returns The state and the actions.
 */
export function useFilesView(sessionId: string): [FilesViewState, FilesViewActions] {
  const getSnapshot = useCallback(() => viewOf(sessionId), [sessionId]);
  const view = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const actions = useMemo<FilesViewActions>(
    () => ({
      setMode: (mode) => {
        update(sessionId, { mode });
      },
      setFilter: (filter) => {
        update(sessionId, { filter, openFile: null, lineTarget: null });
      },
      openFile: (path, line) => {
        if (path === null) update(sessionId, { openFile: null, lineTarget: null });
        else {
          update(sessionId, {
            mode: 'tree',
            openFile: path,
            selected: path,
            lineTarget: line === undefined ? null : { line },
          });
        }
      },
      setExpanded: (path, expanded) => {
        const current = viewOf(sessionId).expanded;
        if (current.has(path) === expanded) return;
        const next = new Set(current);
        if (expanded) next.add(path);
        else next.delete(path);
        update(sessionId, { expanded: next });
      },
    }),
    [sessionId],
  );
  return [view, actions];
}

/** Forgets every view kept in memory (tests start from storage again). */
export function resetFilesViews(): void {
  views.clear();
}
