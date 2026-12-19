import type { SessionDetail } from '@app/protocol';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { useShellLayout } from '../../../shell/layout';
import { ChangesDocument } from '../panels/files/ChangesDocument';
import { IconButton } from '../../../ui/IconButton';
import { documentKey, documentLabel, documentTitle, type DocumentRef } from './document-ref';
import { FileDocument } from './FileDocument';
import { IssueDocument } from './IssueDocument';
import { useDocumentNavigation } from './open-documents';
import { PullRequestDocumentView } from './PullRequestDocument';

/** Props of {@link DocumentPane}. */
export interface DocumentPaneProps {
  /** Session id. */
  sessionId: string;
  /** The session, once loaded. */
  session: SessionDetail | undefined;
  /** The document to show. */
  doc: DocumentRef;
}

/**
 * The center pane while it shows a document instead of the conversation.
 * Escape (outside a field) goes back to the conversation; on phones the
 * document takes the screen under a header with a back button.
 *
 * @param props - See {@link DocumentPaneProps}.
 * @returns The pane.
 */
export function DocumentPane({ sessionId, session, doc }: DocumentPaneProps) {
  const { isMobile } = useShellLayout();
  const { open, backToConversation } = useDocumentNavigation(sessionId);
  const region = useRef<HTMLElement>(null);
  const key = documentKey(doc);
  // A newly shown document takes the focus, so the keyboard continues there.
  useEffect(() => {
    region.current?.focus({ preventScroll: true });
  }, [key]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]') !== null) return;
    event.preventDefault();
    backToConversation();
  };

  let view;
  if (doc.kind === 'file') {
    view = <FileDocument key={key} sessionId={sessionId} session={session} doc={doc} />;
  } else if (doc.kind === 'diff') {
    view = <ChangesDocument key={key} sessionId={sessionId} path={doc.path} />;
  } else if (doc.kind === 'pull') {
    view = (
      <PullRequestDocumentView
        sessionId={sessionId}
        session={session}
        number={doc.number}
        onOpenDocument={open}
      />
    );
  } else {
    view = <IssueDocument sessionId={sessionId} issueRef={doc.ref} />;
  }

  return (
    <section
      ref={region}
      tabIndex={-1}
      aria-label={documentTitle(doc)}
      onKeyDown={onKeyDown}
      className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
    >
      {isMobile && (
        <div className="flex h-12 flex-none items-center gap-1 border-b border-line px-1">
          <IconButton
            icon="arrow-left"
            label="Back to the conversation"
            iconSize={18}
            onClick={backToConversation}
            className="size-11! rounded-[10px]"
          />
          <span className="clip min-w-0 text-ui font-medium text-ink">{documentLabel(doc)}</span>
        </div>
      )}
      {view}
    </section>
  );
}
