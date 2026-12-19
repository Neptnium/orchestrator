import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * The common checkouts of a sandbox, as this runner process prepares them.
 *
 * @remarks
 * Every session of a sandbox runs in its one runner process. A session that
 * joined the sandbox works in a linked worktree of the common checkout,
 * which another session's clone creates (after a reset, the sandbox's
 * workspace starts empty and the sessions attach in any order). Clones
 * register here by target directory, so a linked session waits for the
 * clone in progress, or for one to start, instead of failing on a checkout
 * that does not exist yet.
 */
const inProgress = new Map<string, Promise<unknown>>();

/** Checkouts whose last clone failed, until another clone of them starts. */
const failedSeeds = new Set<string>();

/** How long a linked session waits for a clone of its common checkout to start. */
export const SEED_WAIT_MS = 5 * 60 * 1000;

/** How often a waiting linked session looks for the checkout. */
export const SEED_POLL_MS = 250;

/** Why a linked session found no common checkout to work from. */
export type SharedCheckoutFailure = 'seed_failed' | 'seed_missing';

/**
 * A linked session's common checkout could not be prepared: the session
 * cloning it failed (its own error says why), or no clone of it started in
 * time.
 */
export class SharedCheckoutUnavailableError extends Error {
  /**
   * Creates the error.
   *
   * @param reason - What happened to the common checkout.
   */
  constructor(readonly reason: SharedCheckoutFailure) {
    super(
      reason === 'seed_failed'
        ? 'The shared checkout of this sandbox could not be cloned; the session that clones it reports why.'
        : 'The shared checkout of this sandbox was not cloned in time: no session of the sandbox cloned the repository.',
    );
    this.name = 'SharedCheckoutUnavailableError';
  }
}

/**
 * Registers a clone into a checkout directory while it runs.
 *
 * @param target - Directory the clone creates.
 * @param clone - The clone.
 * @returns The clone's result.
 */
export function trackClone<T>(target: string, clone: () => Promise<T>): Promise<T> {
  failedSeeds.delete(target);
  const running = clone();
  inProgress.set(target, running);
  return running.then(
    (result) => {
      if (inProgress.get(target) === running) inProgress.delete(target);
      return result;
    },
    (error: unknown) => {
      if (inProgress.get(target) === running) {
        inProgress.delete(target);
        failedSeeds.add(target);
      }
      throw error;
    },
  );
}

async function hasCheckout(source: string): Promise<boolean> {
  return stat(join(source, '.git')).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );
}

/**
 * Waits until a linked session's common checkout exists.
 *
 * @param source - The common checkout.
 * @param signal - Aborts the wait (session closed, runner stopping).
 * @param options - `timeoutMs`: longest wait while no clone of it runs; `pollMs`: interval
 *   between two looks.
 * @throws SharedCheckoutUnavailableError when its clone fails, or none
 *   starts before the bound; the signal's reason when aborted.
 */
export async function waitForCommonCheckout(
  source: string,
  signal: AbortSignal,
  { timeoutMs = SEED_WAIT_MS, pollMs = SEED_POLL_MS }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    const running = inProgress.get(source);
    if (running !== undefined) {
      // A clone is bounded by its own timeout and retries.
      try {
        await running;
      } catch {
        throw new SharedCheckoutUnavailableError('seed_failed');
      }
      continue;
    }
    if (await hasCheckout(source)) return;
    if (failedSeeds.has(source)) throw new SharedCheckoutUnavailableError('seed_failed');
    if (Date.now() >= deadline) throw new SharedCheckoutUnavailableError('seed_missing');
    // Rejects with the signal's own reason, like the rest of preparation.
    await delay(pollMs, undefined, { signal }).catch((error: unknown) => {
      signal.throwIfAborted();
      throw error;
    });
  }
}
