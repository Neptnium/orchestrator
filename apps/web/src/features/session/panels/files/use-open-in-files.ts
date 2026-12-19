import type { WorkspacePath } from '@app/protocol';
import { useCallback } from 'react';
import { useSessionAccess } from '../../../../lib/session-access';
import { useDocumentNavigation } from '../../documents/open-documents';

/** Id of the Files tab of the side panel. */
export const FILES_TAB_ID = 'files';

/** Opens a workspace file and optionally marks a one-based line. */
export type OpenWorkspaceFile = (path: WorkspacePath, line?: number) => void;

/**
 * Opens a workspace file in the session's center pane, like a conversation
 * (path links in the chat, review run links), when the viewer may read the
 * workspace.
 *
 * @param sessionId - Session whose workspace holds the file.
 * @param options - Permission override before the session context.
 * @returns The file opener, or null when the workspace cannot be read.
 */
export function useOpenInFiles(
  sessionId: string,
  { canRead }: { canRead?: boolean } = {},
): OpenWorkspaceFile | null {
  const access = useSessionAccess();
  const { open } = useDocumentNavigation(sessionId);
  const readable = canRead ?? access('session.workspace.read') === null;
  const openFile = useCallback<OpenWorkspaceFile>(
    (path, line) => {
      open(line === undefined ? { kind: 'file', path } : { kind: 'file', path, line });
    },
    [open],
  );
  return readable ? openFile : null;
}
