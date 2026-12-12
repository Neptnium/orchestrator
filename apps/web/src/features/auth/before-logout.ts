const cleanup = new Set<() => Promise<void>>();

/**
 * Register signed-in feature cleanup that needs the session cookie.
 *
 * @param action - Cleanup to attempt before ending the session.
 * @returns A function that removes the cleanup registration.
 */
export function beforeLogout(action: () => Promise<void>): () => void {
  cleanup.add(action);
  return () => {
    cleanup.delete(action);
  };
}

/** Wait for mounted features to clean up their signed-in state. */
export async function runLogoutCleanup(): Promise<void> {
  await Promise.allSettled(Array.from(cleanup, async (action) => action()));
}
