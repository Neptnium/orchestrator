import type { WorkspacePath } from '@app/protocol';
import { useParams } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useSessionAccess } from '../../../lib/session-access';
import { useDocumentNavigation } from '../documents/open-documents';

/** Opens the workspace's changes, or one file's diff, in the session's center pane. */
export type OpenTurnDiff = (path?: WorkspacePath) => void;

/**
 * Where the files card leads: its "Review" opens the workspace's changes in
 * the session's center pane, like a file or a pull request; a file row opens
 * that file's diff there. Each is a history entry with its own URL
 * (`/sessions/:id/changes/*`), so Back and deep links work.
 *
 * @returns The opener, or null outside a session page or when the viewer
 *   may not read the workspace (the card then shows no link).
 */
export function useReviewTarget(): OpenTurnDiff | null {
  const sessionId = useParams({ strict: false, select: (params) => params.sessionId });
  const access = useSessionAccess();
  const readable = access('session.workspace.read') === null;
  const { open } = useDocumentNavigation(sessionId ?? '');
  return useMemo(() => {
    if (sessionId === undefined || !readable) return null;
    return (path?: WorkspacePath) => {
      open({ kind: 'diff', path: path ?? null });
    };
  }, [open, readable, sessionId]);
}
