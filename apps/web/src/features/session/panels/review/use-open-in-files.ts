import { useSessionAccess } from '../../../../lib/session-access';
import { useCallback } from 'react';
import { useShellExtensions } from '../../../../shell/extensions';
import { useShellLayout } from '../../../../shell/layout';
import { useFilesView } from '../files/files-view';

/** Id of the Files tab of the side panel (`panels/files/files-tab.ts`). */
export const FILES_TAB_ID = 'files';

/**
 * Where a review comment's file leads: the file's preview in the Files tab
 * of the same panel, when that tab is registered. The panel stays where it
 * is (inline, or the sheet); only its tab changes.
 *
 * @param sessionId - Session whose workspace holds the file.
 * @returns A function opening a file (a comment's path, relative to the
 *   repository root, as in the workspace) in the Files tab, or null without one.
 */
export function useOpenInFiles(sessionId: string): ((path: string) => void) | null {
  const { sidePanelTabs } = useShellExtensions();
  const { setPanelTab } = useShellLayout();
  const [, files] = useFilesView(sessionId);
  const canRead = useSessionAccess()('session.workspace.read') === null;
  const exists = canRead && sidePanelTabs.some((tab) => tab.id === FILES_TAB_ID);
  const open = useCallback(
    (path: string) => {
      files.openFile(path);
      setPanelTab(FILES_TAB_ID);
    },
    [files, setPanelTab],
  );
  return exists ? open : null;
}
