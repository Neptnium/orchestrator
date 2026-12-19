import { useMatches, useNavigate } from '@tanstack/react-router';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  diffDocumentRoute,
  fileDocumentRoute,
  issueDocumentRoute,
  pullDocumentRoute,
} from '../routes';
import { documentFromKey, documentKey, documentLocation, type DocumentRef } from './document-ref';

/** `sessionStorage` key of the open documents of every session of the tab. */
const STORAGE_KEY = 'session.documents';

/** Most documents kept open per session; opening another closes the oldest. */
export const MAX_OPEN_DOCUMENTS = 12;

const EMPTY: readonly string[] = [];
const lists = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();
let loaded = false;

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '{}');
    if (typeof raw !== 'object' || raw === null) return;
    for (const [sessionId, keys] of Object.entries(raw)) {
      if (!Array.isArray(keys)) continue;
      const valid = keys.filter(
        (key): key is string => typeof key === 'string' && documentFromKey(key) !== null,
      );
      if (valid.length > 0) lists.set(sessionId, valid.slice(-MAX_OPEN_DOCUMENTS));
    }
  } catch {
    // Unreadable storage: start with no open documents.
  }
}

function save(sessionId: string, keys: readonly string[]): void {
  if (keys.length === 0) lists.delete(sessionId);
  else lists.set(sessionId, keys);
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(lists)));
  } catch {
    // Storage full or disabled: the tabs still work for this page's life.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The keys of a session's open documents, in tab order.
 *
 * @param sessionId - Session id.
 * @returns The keys (a stable array until they change).
 */
export function openDocumentKeys(sessionId: string): readonly string[] {
  load();
  return lists.get(sessionId) ?? EMPTY;
}

/**
 * Adds a document to a session's tabs (at the end; once).
 *
 * @param sessionId - Session id.
 * @param doc - The document.
 */
export function addOpenDocument(sessionId: string, doc: DocumentRef): void {
  const key = documentKey(doc);
  const keys = openDocumentKeys(sessionId);
  if (keys.includes(key)) return;
  save(sessionId, [...keys, key].slice(-MAX_OPEN_DOCUMENTS));
}

/**
 * Removes a document from a session's tabs.
 *
 * @param sessionId - Session id.
 * @param key - Its key.
 */
export function removeOpenDocument(sessionId: string, key: string): void {
  const keys = openDocumentKeys(sessionId);
  if (keys.includes(key))
    save(
      sessionId,
      keys.filter((candidate) => candidate !== key),
    );
}

/** Forgets every list (tests start from storage again). */
export function resetOpenDocuments(): void {
  lists.clear();
  loaded = false;
}

/**
 * A session's open documents, in tab order.
 *
 * @param sessionId - Session id.
 * @returns The documents.
 */
export function useOpenDocuments(sessionId: string): DocumentRef[] {
  const getSnapshot = useCallback(() => openDocumentKeys(sessionId), [sessionId]);
  const keys = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(
    () => keys.map(documentFromKey).filter((doc): doc is DocumentRef => doc !== null),
    [keys],
  );
}

/**
 * The document the URL shows in the center pane, or null for the conversation.
 *
 * @returns The document of the matched child route of the session page.
 */
export function useActiveDocument(): DocumentRef | null {
  // A string, so the router's frequent state changes do not re-render the page.
  const active = useMatches({
    select: (matches) => {
      for (const match of matches) {
        if (match.routeId === fileDocumentRoute.id) {
          const params = match.params as { _splat?: string };
          const { search } = match;
          const path = params._splat ?? '';
          if (path === '') return null;
          return `${String(search.line ?? '')}\u0000file:${path}`;
        }
        if (match.routeId === diffDocumentRoute.id) {
          const path = (match.params as { _splat?: string })._splat ?? '';
          return `\u0000diff:${path === '' ? '.' : path}`;
        }
        if (match.routeId === pullDocumentRoute.id) {
          return `\u0000pull:${(match.params as { number?: string }).number ?? ''}`;
        }
        if (match.routeId === issueDocumentRoute.id) {
          return `\u0000issue:${(match.params as { ref?: string }).ref ?? ''}`;
        }
      }
      return null;
    },
  });
  return useMemo(() => {
    if (active === null) return null;
    const split = active.indexOf('\u0000');
    const doc = documentFromKey(active.slice(split + 1));
    const line = Number(active.slice(0, split));
    return doc?.kind === 'file' && line > 0 ? { ...doc, line } : doc;
  }, [active]);
}

/** Opening, closing and leaving the documents of a session. */
export interface DocumentNavigation {
  /** Shows a document in the center pane and adds its tab. */
  open: (doc: DocumentRef) => void;
  /**
   * Closes a tab. Closing the shown document shows the tab after it, the
   * one before it, or the conversation.
   */
  close: (doc: DocumentRef) => void;
  /** Shows the conversation again (the tabs stay). */
  backToConversation: () => void;
}

/**
 * Navigation between a session's conversation and its documents. Every
 * change is a history entry, so the browser's Back returns to what was shown.
 *
 * @param sessionId - Session id.
 * @returns The actions.
 */
export function useDocumentNavigation(sessionId: string): DocumentNavigation {
  const navigate = useNavigate();
  const active = useActiveDocument();
  const activeKey = active === null ? null : documentKey(active);
  return useMemo<DocumentNavigation>(() => {
    const backToConversation = () => {
      void navigate({ to: '/sessions/$sessionId', params: { sessionId } });
    };
    return {
      open: (doc) => {
        addOpenDocument(sessionId, doc);
        void navigate(documentLocation(sessionId, doc));
      },
      close: (doc) => {
        const key = documentKey(doc);
        const keys = openDocumentKeys(sessionId);
        const index = keys.indexOf(key);
        removeOpenDocument(sessionId, key);
        if (key !== activeKey) return;
        const remaining = openDocumentKeys(sessionId);
        const next = remaining[index] ?? remaining[index - 1];
        const nextDoc = next === undefined ? null : documentFromKey(next);
        if (nextDoc === null) backToConversation();
        else void navigate(documentLocation(sessionId, nextDoc));
      },
      backToConversation,
    };
  }, [navigate, sessionId, activeKey]);
}
