import type { WorkspacePath } from '@app/protocol';
import { useEffect } from 'react';
import { useSessionAccess } from '../../../../lib/session-access';
import { ChangesView } from './ChangesView';
import { useFilesView } from './files-view';
import { PanelMessage } from './PanelMessage';

/** Props of {@link ChangesDocument}. */
export interface ChangesDocumentProps {
  /** Session whose workspace changed. */
  sessionId: string;
  /** File whose diff to open and scroll to; null for every change. */
  path: WorkspacePath | null;
}

/**
 * The workspace's changes in the session's center pane, like a file or a
 * pull request: the files card's "Review" opens every change, a file row its
 * own diff. The same review as the Files panel's Changes (scope, viewed
 * marks, review threads), at the center pane's width.
 *
 * @param props - Session and the file to open.
 * @returns The document.
 */
export function ChangesDocument({ sessionId, path }: ChangesDocumentProps) {
  const access = useSessionAccess();
  const denied = access('session.workspace.read');
  const [, files] = useFilesView(sessionId);
  useEffect(() => {
    if (path !== null) files.openInReview(path);
  }, [files, path]);
  const slash = path === null ? -1 : path.lastIndexOf('/');
  const name = path === null ? 'Changes' : path.slice(slash + 1);
  const folder = path === null ? 'Workspace changes' : path.slice(0, Math.max(slash, 0));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-h-14 flex-none flex-col justify-center border-b border-line px-5 py-2 mobile:px-3">
        <h2 className="m-0 clip min-w-0 text-ui font-medium text-ink" title={path ?? undefined}>
          {name}
        </h2>
        <p className="m-0 mono clip min-w-0 text-meta text-ink-3">
          {folder === '' ? 'Workspace root' : folder}
        </p>
      </header>
      {denied === null ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <ChangesView sessionId={sessionId} readable filter="" />
        </div>
      ) : (
        <PanelMessage icon="lock" title="You cannot read this workspace" description={denied} />
      )}
    </div>
  );
}
