import { useQuery } from '@tanstack/react-query';
import type { SidePanelTabBadge } from '../../../../shell/extensions';
import { workspaceGitQuery } from './queries';
import { useWorkspaceSession } from './use-workspace-refresh';

/**
 * Badge of the Files switch in the top bar (SPEC.md "Top bar"): the number
 * of changed files from the workspace's git summary, kept current like the
 * panel.
 *
 * @param sessionId - Session of the page.
 * @returns The badge, or null without changes or while the summary is unknown.
 */
export function useFilesBadge(sessionId: string): SidePanelTabBadge | null {
  const { readable } = useWorkspaceSession(sessionId);
  const { data } = useQuery(workspaceGitQuery(sessionId, readable));
  if (!readable || data === undefined || data.changedFiles === 0) return null;
  return { count: data.changedFiles, description: 'changed' };
}
