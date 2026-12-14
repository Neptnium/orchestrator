import type { WorkspacePath } from '@app/protocol';
import { useCallback } from 'react';
import { useSessionAccess } from '../../../../lib/session-access';
import { useShellExtensions } from '../../../../shell/extensions';
import { useShellLayout } from '../../../../shell/layout';
import { useFilesView } from './files-view';

/** Id of the Files tab of the side panel. */
export const FILES_TAB_ID = 'files';

/** Opens a file in the Files tab and optionally highlights a one-based line. */
export type OpenWorkspaceFile = (path: WorkspacePath, line?: number) => void;

/**
 * Opens a workspace preview when permitted and the Files tab is available.
 * A chat chip reveals the panel, while links inside a panel can keep it in place.
 * @param sessionId - Session whose workspace holds the file.
 * @param options - Permission override before the session context, and whether to reveal the panel.
 * @returns The file opener, or null when the viewer is unavailable.
 */
export function useOpenInFiles(
  sessionId: string,
  { canRead, reveal = false }: { canRead?: boolean; reveal?: boolean } = {},
): OpenWorkspaceFile | null {
  const { sidePanelTabs } = useShellExtensions();
  const { panelInline, setPanelOpen, setPanelTab, setSheetOpen } = useShellLayout();
  const [, files] = useFilesView(sessionId);
  const access = useSessionAccess();
  const exists =
    (canRead ?? access('session.workspace.read') === null) &&
    sidePanelTabs.some((tab) => tab.id === FILES_TAB_ID);
  const open = useCallback<OpenWorkspaceFile>(
    (path, line) => {
      files.openFile(path, line);
      setPanelTab(FILES_TAB_ID);
      if (reveal) {
        if (panelInline) setPanelOpen(true);
        else setSheetOpen(true);
      }
    },
    [files, panelInline, reveal, setPanelOpen, setPanelTab, setSheetOpen],
  );
  return exists ? open : null;
}
