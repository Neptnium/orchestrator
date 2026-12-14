import type { SidePanelTab } from '../../../../shell/extensions';
import { FilesTab } from './FilesTab';
import { FilesToolbar } from './FilesToolbar';
import { FILES_TAB_ID } from './use-open-in-files';
import { useFilesBadge } from './use-files-badge';

/**
 * The Files tab of the session side panel, as registered with the shell
 * (`src/app/registry.ts`): folder switch with the changed-files badge, the
 * filter in the top bar, the tree filling the panel column.
 */
export const filesPanelTab: SidePanelTab = {
  id: FILES_TAB_ID,
  label: 'Files',
  icon: 'folder',
  Component: FilesTab,
  Toolbar: FilesToolbar,
  permission: 'session.workspace.read',
  useBadge: useFilesBadge,
  fill: true,
};
