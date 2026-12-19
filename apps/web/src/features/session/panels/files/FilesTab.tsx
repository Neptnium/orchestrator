import type { WorkspaceListing, WorkspacePath } from '@app/protocol';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SidePanelTabProps } from '../../../../shell/extensions';
import { SegmentedControl } from '../../../../ui/SegmentedControl';
import { ChangesView } from './ChangesView';
import { FilePreview } from './FilePreview';
import { FilesFooter } from './FilesFooter';
import { filesTreeId } from './FilesToolbar';
import { FileTree } from './FileTree';
import { useFilesView, type FilesViewActions, type FilesViewState } from './files-view';
import { PanelMessage } from './PanelMessage';
import { workspaceKeys, workspaceTreeQuery } from './queries';
import { buildTreeRows, type DirectoryLookup } from './tree-model';
import { useWorkspaceSession } from './use-workspace-refresh';
import { describeWorkspaceError } from './workspace-errors';

/** Props of {@link TreeView}. */
interface TreeViewProps {
  /** Session id. */
  sessionId: string;
  /** Whether the workspace can be read. */
  readable: boolean;
  /** Whether opening the view should contact a sleeping workspace even with cached data. */
  wakeOnMount: boolean;
  /** The session's files view. */
  view: FilesViewState;
  /** Its actions. */
  actions: FilesViewActions;
  /** Focuses the tree when it appears (back from the preview). */
  focusOnMount: boolean;
  /** Opens a file. */
  onOpen: (path: WorkspacePath) => void;
}

/**
 * The tree, or what the panel shows instead: loading, the root's error with
 * a retry, an empty workspace, no match for the filter. Directories load when
 * expanded (one request each, cached), so only the root is asked for at first.
 *
 * @param props - See {@link TreeViewProps}.
 * @returns The tree or the message.
 */
function TreeView({
  sessionId,
  readable,
  wakeOnMount,
  view,
  actions,
  focusOnMount,
  onOpen,
}: TreeViewProps) {
  const queryClient = useQueryClient();
  const root = useQuery({
    ...workspaceTreeQuery(sessionId, '', readable),
    refetchOnMount: wakeOnMount ? 'always' : true,
  });
  const lookup: DirectoryLookup = (path) => {
    const state = queryClient.getQueryState<WorkspaceListing>(workspaceKeys.tree(sessionId, path));
    if (state === undefined) return undefined;
    if (state.data !== undefined) return { status: 'ready', listing: state.data };
    if (state.status === 'error') return { status: 'error', error: state.error };
    return { status: 'loading' };
  };
  const { rows, matches } = buildTreeRows({
    lookup,
    expanded: view.expanded,
    filter: view.filter,
  });
  // Observes (and so loads) every directory shown open; their rows update when they answer.
  const open = rows.flatMap((row) =>
    row.kind === 'entry' && row.isDirectory && row.expanded ? [row.path] : [],
  );
  useQueries({ queries: open.map((path) => workspaceTreeQuery(sessionId, path, readable)) });

  if (root.data === undefined) {
    if (root.error !== null) {
      const problem = describeWorkspaceError(root.error, 'files');
      return (
        <PanelMessage
          alert
          icon="folder"
          title={problem.title}
          description={problem.description}
          onRetry={
            problem.retry
              ? () => {
                  void root.refetch();
                }
              : undefined
          }
        />
      );
    }
    return <PanelMessage busy title="Loading files…" />;
  }
  if (root.data.entries.length === 0) {
    return (
      <PanelMessage
        icon="folder"
        title="No files yet"
        description="The workspace is empty. Files the agent creates appear here."
      />
    );
  }
  return (
    <>
      <p role="status" className="v2-sr-only">
        {matches === null ? '' : `${matches} matching ${matches === 1 ? 'entry' : 'entries'}`}
      </p>
      {matches === 0 ? (
        <PanelMessage
          icon="search"
          title="No match"
          description={`No loaded file or folder matches “${view.filter.trim()}”. Open a folder to search inside it.`}
        />
      ) : (
        <FileTree
          id={filesTreeId(sessionId)}
          rows={rows}
          selected={view.selected}
          focusOnMount={focusOnMount}
          onToggle={actions.setExpanded}
          onOpen={onOpen}
          onRetry={(directory) => {
            void queryClient.refetchQueries({
              queryKey: workspaceKeys.tree(sessionId, directory),
              exact: true,
            });
          }}
        />
      )}
    </>
  );
}

/**
 * The side panel's Files tab (V2WorkerFiles.html): the workspace tree read
 * from the runner, with git marks, filtered from the toolbar, a file preview
 * in place of the tree, and the git footer. The session page keeps its
 * queries current (`useWorkspaceAutoRefresh`): they are read again when a
 * turn completes, the workspace becomes ready or the runner reconnects.
 *
 * @param props - Session id.
 * @returns The tab content (fills the panel column).
 */
export function FilesTab({ sessionId }: SidePanelTabProps) {
  const { session, readable, ended } = useWorkspaceSession(sessionId);
  const sandboxStatus = session?.sandbox?.status;
  const wakeOnMount =
    sandboxStatus === 'sleeping' ||
    sandboxStatus === 'idle_stopping' ||
    sandboxStatus === 'wake_failed';
  const [view, actions] = useFilesView(sessionId);
  const [returning, setReturning] = useState(false);

  if (ended) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PanelMessage
          icon="folder"
          title="Session ended"
          description="Its runner stopped with it, so the workspace can no longer be read."
        />
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-line px-2 py-1.5">
        <SegmentedControl
          label="Workspace view"
          className="mobile:[&_button]:min-h-10"
          value={view.mode}
          options={[
            { value: 'tree', label: 'Tree', panelId: `${sessionId}-tree-panel` },
            { value: 'changes', label: 'Changes', panelId: `${sessionId}-changes-panel` },
          ]}
          onChange={actions.setMode}
        />
      </div>
      <div
        role="tabpanel"
        aria-label={view.mode === 'changes' ? 'Changes' : 'Tree'}
        id={`${sessionId}-${view.mode}-panel`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {view.mode === 'changes' ? (
          <ChangesView
            key={sessionId}
            sessionId={sessionId}
            readable={readable}
            filter={view.filter}
          />
        ) : view.openFile === null ? (
          <TreeView
            sessionId={sessionId}
            readable={readable}
            wakeOnMount={wakeOnMount}
            view={view}
            actions={actions}
            focusOnMount={returning}
            onOpen={(path) => {
              setReturning(false);
              actions.openFile(path);
            }}
          />
        ) : (
          <FilePreview
            key={view.openFile}
            sessionId={sessionId}
            path={view.openFile}
            lineTarget={view.lineTarget}
            readable={readable}
            wakeOnMount={wakeOnMount}
            onBack={() => {
              setReturning(true);
              actions.openFile(null);
            }}
          />
        )}
        {view.mode === 'tree' && <FilesFooter sessionId={sessionId} readable={readable} />}
      </div>
    </div>
  );
}
