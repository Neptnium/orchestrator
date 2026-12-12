import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { workspaceKeys } from './queries';
import { refreshWorkspace } from './use-workspace-refresh';

/**
 * Number of listeners of a query cache.
 *
 * @param client - Query client.
 * @returns How many subscribers its cache has.
 */
function cacheListeners(client: QueryClient): number {
  return (client.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners.size;
}

/**
 * Starts a workspace listing read that never answers.
 *
 * @param client - Query client.
 * @param sessionId - Session id.
 */
function readForever(client: QueryClient, sessionId: string): void {
  client
    .query({
      queryKey: workspaceKeys.tree(sessionId, ''),
      queryFn: () => new Promise<never>(() => undefined),
    })
    .catch(() => undefined);
}

/** Lets queued microtasks and timers run. */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('refreshWorkspace', () => {
  it('lets go of reads the cache removed (logout) and can watch again afterwards', async () => {
    const client = new QueryClient();
    readForever(client, 's-1');
    refreshWorkspace(client, 's-1');
    await tick();
    // The read in flight is watched, to be read again once it settles.
    expect(cacheListeners(client)).toBe(1);

    // Logging out clears the cache: the read is cancelled without settling.
    client.clear();
    await tick();
    expect(client.getQueryCache().getAll()).toEqual([]);
    expect(cacheListeners(client)).toBe(0);

    readForever(client, 's-1');
    refreshWorkspace(client, 's-1');
    await tick();
    expect(cacheListeners(client)).toBe(1);
    client.clear();
    expect(cacheListeners(client)).toBe(0);
  });

  it('makes calls in the same task one refresh', async () => {
    const client = new QueryClient();
    let reads = 0;
    const observer = client.getQueryCache().build(client, {
      queryKey: workspaceKeys.git('s-2'),
      queryFn: () => {
        reads += 1;
        return Promise.resolve(reads);
      },
    });
    await observer.fetch();
    expect(reads).toBe(1);
    refreshWorkspace(client, 's-2');
    refreshWorkspace(client, 's-2');
    await tick();
    // Nothing observes the query: it is only marked stale, once.
    expect(reads).toBe(1);
    expect(client.getQueryState(workspaceKeys.git('s-2'))?.isInvalidated).toBe(true);
    client.clear();
  });
});
