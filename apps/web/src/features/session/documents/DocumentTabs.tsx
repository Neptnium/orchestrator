import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, type ReactNode } from 'react';
import { cx } from '../../../ui/cx';
import {
  type DocumentStateLook,
  ISSUE_STATE_LOOK,
  issueStateOf,
  PULL_REQUEST_STATE_LOOK,
} from '../../../ui/document-state';
import { Icon } from '../../../ui/Icon';
import { TONE_TEXT_CLASS } from '../../../ui/tone';
import { pullRequestQuery } from '../panels/info/queries';
import { pullRequestDocumentQuery, sessionIssueQuery } from './queries';
import {
  documentKey,
  documentLabel,
  documentLocation,
  documentTitle,
  type DocumentRef,
  issueRefOf,
} from './document-ref';
import { addOpenDocument, useDocumentNavigation, useOpenDocuments } from './open-documents';

/** Classes shared by the top bar's tabs: the session's and the documents'. */
export const TAB_CLASSES =
  'inline-flex h-[34px] min-w-0 items-center gap-2 rounded-[9px] border text-ui';

/** Classes of the tab in front. */
export const ACTIVE_TAB_CLASSES = 'border-white/[0.06] bg-selected text-ink';

/** Classes of a tab behind. */
export const INACTIVE_TAB_CLASSES = 'hov border-transparent text-ink-2 hover:text-ink';

/**
 * An issue's glyph (a circle with a dot), drawn at the icon sizes of SPEC.md.
 *
 * @param props - Size in pixels and classes.
 * @returns The SVG.
 */
export function IssueGlyph({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      className={cx('flex-none', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" />
    </svg>
  );
}

/**
 * The state of a pull request or issue tab, from the queries its view already
 * filled: no request of its own (the cache only), so a tab of a document not
 * read yet keeps its kind's neutral glyph until the view reads it.
 *
 * @param sessionId - The session.
 * @param doc - The document.
 * @returns How its state is drawn, or null when unknown.
 */
function useDocumentStateLook(sessionId: string, doc: DocumentRef): DocumentStateLook | null {
  const cacheOnly = { enabled: false } as const;
  const stored = useQuery({ ...pullRequestQuery(sessionId), ...cacheOnly });
  const pull = useQuery({
    ...pullRequestDocumentQuery(sessionId, doc.kind === 'pull' ? doc.number : undefined),
    ...cacheOnly,
  });
  const linked = useQuery({ ...sessionIssueQuery(sessionId), ...cacheOnly });
  const other = useQuery({
    ...sessionIssueQuery(sessionId, false, doc.kind === 'issue' ? doc.ref : undefined),
    ...cacheOnly,
  });
  if (doc.kind === 'pull') {
    const own =
      stored.data?.kind === 'found' && stored.data.pullRequest.number === doc.number
        ? stored.data.pullRequest
        : undefined;
    const state = own?.state ?? pull.data?.detail?.state;
    return state === undefined ? null : PULL_REQUEST_STATE_LOOK[state];
  }
  if (doc.kind === 'issue') {
    const issue =
      linked.data != null && issueRefOf(linked.data.key) === doc.ref ? linked.data : other.data;
    const state = issue == null ? null : issueStateOf(issue);
    return state === null ? null : ISSUE_STATE_LOOK[state];
  }
  return null;
}

/**
 * The glyph of a document: its state's icon and colour for a pull request or
 * issue whose state is known, else its kind's.
 *
 * @param props - The document and, for a tab, its state.
 * @returns The icon.
 */
export function DocumentIcon({
  doc,
  look = null,
}: {
  doc: DocumentRef;
  look?: DocumentStateLook | null;
}): ReactNode {
  if (look !== null) {
    return (
      <Icon name={look.icon} size={14} className={cx('flex-none', TONE_TEXT_CLASS[look.tone])} />
    );
  }
  if (doc.kind === 'issue') return <IssueGlyph />;
  return (
    <Icon
      name={doc.kind === 'pull' ? 'pull-request' : doc.kind === 'diff' ? 'review' : 'file'}
      size={14}
      className="flex-none"
    />
  );
}

/**
 * The open documents of a session as tabs beside its own tab in the top bar
 * (agent-orchestrator's center tabs): a link that shows the document, and a
 * close button. The document in the URL always has a tab, so a reload or a
 * shared link restores it.
 *
 * @param props - Session id and the shown document.
 * @returns The tabs, or nothing when none is open.
 */
export function DocumentTabs({
  sessionId,
  active,
}: {
  sessionId: string;
  active: DocumentRef | null;
}) {
  const docs = useOpenDocuments(sessionId);
  const { close } = useDocumentNavigation(sessionId);
  const activeKey = active === null ? null : documentKey(active);
  useEffect(() => {
    if (active !== null) addOpenDocument(sessionId, active);
  }, [sessionId, active]);
  if (docs.length === 0) return null;
  return (
    <ul
      aria-label="Open documents"
      className="m-0 flex min-w-0 list-none items-center gap-1 overflow-x-auto p-0 [scrollbar-width:none]"
    >
      {docs.map((doc) => {
        const key = documentKey(doc);
        const current = key === activeKey;
        const label = documentLabel(doc);
        return (
          <li key={key} className="flex min-w-0 flex-none">
            <div
              className={cx(
                TAB_CLASSES,
                'max-w-[220px] pr-1 pl-2.5',
                current ? ACTIVE_TAB_CLASSES : INACTIVE_TAB_CLASSES,
              )}
            >
              <Link
                {...documentLocation(sessionId, doc)}
                aria-current={current ? 'page' : undefined}
                title={documentTitle(doc)}
                className="flex min-w-0 items-center gap-2 text-inherit no-underline"
              >
                <TabGlyph sessionId={sessionId} doc={doc} />
                <span className="clip min-w-0">{label}</span>
                <span className="sr-only">, {documentTitle(doc)}</span>
              </Link>
              <button
                type="button"
                aria-label={`Close ${documentTitle(doc)}`}
                onClick={() => {
                  close(doc);
                }}
                className="hov inline-flex size-6 flex-none items-center justify-center rounded-[6px] border-0 bg-transparent text-ink-3 hover:text-ink"
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A tab's glyph, with its document's state and the state in words for screen readers.
 * @param props - The session and the tab's document.
 * @returns The glyph.
 */
function TabGlyph({ sessionId, doc }: { sessionId: string; doc: DocumentRef }) {
  const look = useDocumentStateLook(sessionId, doc);
  return (
    <>
      <DocumentIcon doc={doc} look={look} />
      {look !== null && <span className="sr-only">{look.label}</span>}
    </>
  );
}
