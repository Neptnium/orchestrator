import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The common checkouts of a sandbox, as this runner process prepares them.
 *
 * @remarks
 * Every session of a sandbox runs in its one runner process. A session that
 * joined the sandbox works in a linked worktree of the common checkout. After
 * a reset the workspace is empty, so whichever session prepares first clones
 * that checkout: a linked session seeds it itself when it is missing, and the
 * others reuse it. Clones register here by target directory, so a session
 * finding a clone of its checkout in progress awaits it instead of cloning
 * again, and a failed clone is remembered, so the later linked sessions fail
 * once with a clear message instead of each repeating it.
 */
const inProgress = new Map<string, Promise<unknown>>();

/** Checkouts whose last clone failed, until another clone of them starts. */
const failedSeeds = new Set<string>();

/**
 * A linked session's common checkout could not be cloned: the session that
 * tried first reports the git failure.
 */
export class SharedCheckoutUnavailableError extends Error {
  /** Creates the error. */
  constructor() {
    super(
      'The shared checkout of this sandbox could not be cloned; the session that cloned it first reports why.',
    );
    this.name = 'SharedCheckoutUnavailableError';
  }
}

/**
 * Registers a clone into a checkout directory while it runs.
 *
 * @param target - Directory the clone creates.
 * @param signal - The clone's signal: a clone cancelled with its session
 *   (stopped, runner stopping) is not a failed seed, so another session
 *   clones instead.
 * @param clone - The clone.
 * @returns The clone's result.
 */
export function trackClone<T>(
  target: string,
  signal: AbortSignal,
  clone: () => Promise<T>,
): Promise<T> {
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
        if (!signal.aborted) failedSeeds.add(target);
      }
      throw error;
    },
  );
}

/**
 * Tells whether a directory holds a git checkout.
 *
 * @param source - The directory.
 * @returns True when it has a `.git` entry.
 */
export async function hasCheckout(source: string): Promise<boolean> {
  return stat(join(source, '.git')).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );
}

/**
 * Makes sure a linked session's common checkout exists, cloning it when no
 * one did.
 *
 * @param source - The common checkout.
 * @param seed - Clones it; called at most once per missing checkout.
 * @throws SharedCheckoutUnavailableError when its clone failed (in this
 *   session's wait or before it); the clone's own error when this session's
 *   clone fails. A clone cancelled with its session does not fail the others:
 *   the next one clones.
 */
export async function ensureCommonCheckout(
  source: string,
  seed: () => Promise<unknown>,
): Promise<void> {
  for (;;) {
    const running = inProgress.get(source);
    if (running !== undefined) {
      try {
        await running;
      } catch {
        // A failed clone is reported once; a cancelled one is taken over.
        if (failedSeeds.has(source)) throw new SharedCheckoutUnavailableError();
      }
      continue;
    }
    if (failedSeeds.has(source)) throw new SharedCheckoutUnavailableError();
    if (await hasCheckout(source)) return;
    // Checked again without yielding: a clone registers synchronously.
    if (inProgress.has(source) || failedSeeds.has(source)) continue;
    await seed();
    return;
  }
}
