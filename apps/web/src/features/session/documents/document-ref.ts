import type { WorkspacePath } from '@app/protocol';

/**
 * A document a session can show in its center pane in place of the
 * conversation: a workspace file, the workspace's changes (all of them, or
 * one file's diff), the session's pull request, or the issue it was started
 * from.
 */
export type DocumentRef =
  | { kind: 'file'; path: WorkspacePath; line?: number }
  | { kind: 'diff'; path: WorkspacePath | null }
  | { kind: 'pull'; number: number }
  | { kind: 'issue'; ref: string };

/**
 * Stable identity of a document, for its tab (a file's line is not part of it).
 *
 * @param doc - The document.
 * @returns The key, such as `file:src/a.ts`, `pull:12` or `issue:ENG-4`.
 */
export function documentKey(doc: DocumentRef): string {
  switch (doc.kind) {
    case 'file':
      return `file:${doc.path}`;
    case 'diff':
      // `.` (the workspace root) stands for every change.
      return `diff:${doc.path ?? '.'}`;
    case 'pull':
      return `pull:${String(doc.number)}`;
    case 'issue':
      return `issue:${doc.ref}`;
  }
}

/**
 * Reads a document key back.
 *
 * @param key - A key from {@link documentKey}.
 * @returns The document, or null for a key this version does not know.
 */
export function documentFromKey(key: string): DocumentRef | null {
  const colon = key.indexOf(':');
  const kind = key.slice(0, colon);
  const rest = key.slice(colon + 1);
  if (colon < 0 || rest === '') return null;
  if (kind === 'file') return { kind: 'file', path: rest };
  if (kind === 'diff') return { kind: 'diff', path: rest === '.' ? null : rest };
  if (kind === 'issue') return { kind: 'issue', ref: rest };
  const number = Number(rest);
  return kind === 'pull' && Number.isInteger(number) && number > 0
    ? { kind: 'pull', number }
    : null;
}

/**
 * The route parameter of an issue: its key without a leading `#`
 * (`#42` → `42`, `ENG-4` stays).
 *
 * @param key - Tracker key.
 * @returns The parameter.
 */
export function issueRefOf(key: string): string {
  return key.replace(/^#/, '');
}

/**
 * Short label of a document's tab.
 *
 * @param doc - The document.
 * @returns A file's name, "Changes" or a diffed file's name, `#12` for a pull
 *   request, the issue's key.
 */
export function documentLabel(doc: DocumentRef): string {
  switch (doc.kind) {
    case 'file':
      return doc.path.slice(doc.path.lastIndexOf('/') + 1);
    case 'diff':
      return doc.path === null ? 'Changes' : doc.path.slice(doc.path.lastIndexOf('/') + 1);
    case 'pull':
      return `#${String(doc.number)}`;
    case 'issue':
      return /^\d+$/.test(doc.ref) ? `#${doc.ref}` : doc.ref;
  }
}

/**
 * Accessible description of a document's tab.
 *
 * @param doc - The document.
 * @returns "File src/a.ts", "Changes", "Diff of src/a.ts", "Pull request #12",
 *   "Issue ENG-4".
 */
export function documentTitle(doc: DocumentRef): string {
  switch (doc.kind) {
    case 'file':
      return `File ${doc.path}`;
    case 'diff':
      return doc.path === null ? 'Changes' : `Diff of ${doc.path}`;
    case 'pull':
      return `Pull request #${String(doc.number)}`;
    case 'issue':
      return `Issue ${documentLabel(doc)}`;
  }
}

/** Where a document lives: the arguments of a router `Link` or `navigate`. */
export type DocumentLocation =
  | {
      to: '/sessions/$sessionId/files/$';
      params: { sessionId: string; _splat: string };
      search: { line?: number };
    }
  | { to: '/sessions/$sessionId/changes/$'; params: { sessionId: string; _splat: string } }
  | { to: '/sessions/$sessionId/pull/$number'; params: { sessionId: string; number: string } }
  | { to: '/sessions/$sessionId/issues/$ref'; params: { sessionId: string; ref: string } };

/**
 * The route of a document of a session.
 *
 * @param sessionId - Session id.
 * @param doc - The document.
 * @returns The router location.
 */
export function documentLocation(sessionId: string, doc: DocumentRef): DocumentLocation {
  switch (doc.kind) {
    case 'file':
      return {
        to: '/sessions/$sessionId/files/$',
        params: { sessionId, _splat: doc.path },
        search: doc.line === undefined ? {} : { line: doc.line },
      };
    case 'diff':
      return {
        to: '/sessions/$sessionId/changes/$',
        params: { sessionId, _splat: doc.path ?? '' },
      };
    case 'pull':
      return {
        to: '/sessions/$sessionId/pull/$number',
        params: { sessionId, number: String(doc.number) },
      };
    case 'issue':
      return { to: '/sessions/$sessionId/issues/$ref', params: { sessionId, ref: doc.ref } };
  }
}
