import { useQueryClient } from '@tanstack/react-query';
import type { KeyboardEvent } from 'react';
import type { SidePanelToolbarProps } from '../../../../shell/extensions';
import { cx } from '../../../../ui/cx';
import { IconButton } from '../../../../ui/IconButton';
import { SearchField } from '../../../../ui/SearchField';
import { Tooltip } from '../../../../ui/Tooltip';
import { useFilesView } from './files-view';
import { workspaceKeys } from './queries';

/**
 * Id of a session's files tree, where ArrowDown in the filter moves focus.
 *
 * @param sessionId - Session id.
 * @returns The element id.
 */
export function filesTreeId(sessionId: string): string {
  return `files-tree-${sessionId}`;
}

/**
 * The Files tab's toolbar (V2WorkerFiles.html: in the top bar after the panel
 * switches; at the top of the sheet on phones): the "Filter files" field and
 * a refresh button. The filter narrows the loaded entries as you type;
 * Escape clears it and ArrowDown moves into the tree.
 *
 * @param props - Session id and placement.
 * @returns The toolbar.
 */
export function FilesToolbar({ sessionId, placement }: SidePanelToolbarProps) {
  const queryClient = useQueryClient();
  const [view, actions] = useFilesView(sessionId);
  const sheet = placement === 'sheet';

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape' && view.filter !== '') {
      // Clears the field first; a second Escape reaches the sheet.
      event.preventDefault();
      actions.setFilter('');
    } else if (event.key === 'ArrowDown') {
      const row = document
        .getElementById(filesTreeId(sessionId))
        ?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]');
      if (row === null || row === undefined) return;
      event.preventDefault();
      row.focus();
    }
  };

  return (
    <div className={cx('flex items-center gap-1', sheet && 'w-full')}>
      <SearchField
        label="Filter files"
        placeholder="Filter files"
        value={view.filter}
        onChange={(event) => {
          actions.setFilter(event.target.value);
        }}
        onKeyDown={onKeyDown}
        className={sheet ? 'h-10! w-auto! flex-1' : 'w-[240px]!'}
      />
      <Tooltip content="Refresh files">
        {(tooltip) => (
          <IconButton
            {...tooltip}
            icon="refresh"
            label="Refresh files"
            onClick={() => {
              void queryClient.invalidateQueries({ queryKey: workspaceKeys.all(sessionId) });
            }}
            className={sheet ? 'size-10!' : undefined}
          />
        )}
      </Tooltip>
    </div>
  );
}
