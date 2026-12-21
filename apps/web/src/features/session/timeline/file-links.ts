import { isWorkspacePath, type WorkspaceListing } from '@app/protocol';
import { matchQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useSyncExternalStore } from 'react';
import { workspaceKeys } from '../panels/files/queries';
import type { OpenWorkspaceFile } from '../panels/files/use-open-in-files';

/** The current timeline's session and authorized center-pane file opener. */
export const ChatFileLinks = createContext<{ sessionId: string; open: OpenWorkspaceFile } | null>(
  null,
);

/**
 * Resolves a bare name against the file tree already loaded for this session.
 * @param sessionId - Session that owns the cached directory listings.
 * @param name - Bare filename in an inline code span.
 * @returns A unique loaded file path, or null until one can be identified.
 */
export function useLoadedFilePath(sessionId: string, name: string): string | null {
  const client = useQueryClient();
  const subscribe = useCallback(
    (notify: () => void) =>
      client.getQueryCache().subscribe(({ query }) => {
        if (matchQuery({ queryKey: workspaceKeys.trees(sessionId) }, query)) notify();
      }),
    [client, sessionId],
  );
  const snapshot = () => {
    let path: string | null = null;
    for (const [, listing] of client.getQueriesData<WorkspaceListing>({
      queryKey: workspaceKeys.trees(sessionId),
    })) {
      if (
        listing === undefined ||
        !listing.entries.some((entry) => entry.type === 'file' && entry.name === name)
      )
        continue;
      if (path !== null) return null;
      path = listing.path === '' ? name : `${listing.path}/${name}`;
      if (!isWorkspacePath(path)) return null;
    }
    return path;
  };
  return useSyncExternalStore(subscribe, snapshot);
}
