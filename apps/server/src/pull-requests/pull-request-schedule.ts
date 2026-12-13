import type { Mergeability } from '@app/protocol';
import type { GitHostErrorKind } from '../git-host/git-host-provider.js';

/*
 * When the sync reads a pull request next: often while something is
 * happening, rarely while nothing is, never once it is closed or merged;
 * and how long it waits after a failure. Pure functions of the stored state
 * and the clock.
 */

/**
 * Periods of the pull request sync, in milliseconds.
 *
 * @remarks
 * - `fast`: checks are running, the host still computes mergeability, an
 *   automatic fix is in flight, the pull request just changed, or its
 *   session is working (a push is likely).
 * - `normal`: the pull request or its session moved in the last half hour.
 * - `quiet`: nothing moved for half an hour.
 * - `discoveryActive`, `discoveryIdle`: no pull request is linked yet and
 *   the server looks for one on the session's branch, while the session was
 *   active in the last ten minutes, and otherwise.
 *
 * A read that changes nothing is a conditional request the host answers
 * with 304, which does not count against its rate limit.
 */
export const SYNC_PERIODS_MS = {
  fast: 15_000,
  normal: 60_000,
  quiet: 300_000,
  discoveryActive: 30_000,
  discoveryIdle: 300_000,
} as const;

/** How recent a change must be for the `fast` period. */
export const RECENT_CHANGE_MS = 2 * 60_000;

/** How long an unknown mergeability keeps the `fast` period after the last change. */
export const MERGEABILITY_WAIT_MS = 10 * 60_000;

/** How recent a change must be for the `normal` period. */
export const WARM_MS = 30 * 60_000;

/** How recent a session's activity must be for the `discoveryActive` period. */
export const DISCOVERY_ACTIVE_MS = 10 * 60_000;

/** Wait after the first failed sync; doubles with every consecutive failure. */
export const ERROR_BACKOFF_BASE_MS = 30_000;

/** Longest wait between two attempts after transient failures. */
export const ERROR_BACKOFF_MAX_MS = 15 * 60_000;

/**
 * Wait after a failure that retrying soon cannot fix: the server's identity
 * on the git host is refused, lacks a permission, or cannot see the
 * repository (the App is not installed on it).
 */
export const ACCESS_BACKOFF_MS = 30 * 60_000;

/** Wait after a rate limit that does not say when it ends. */
export const RATE_LIMIT_DEFAULT_WAIT_MS = 60_000;

/** Shortest wait after a rate limit, so a host clock slightly ahead does not cause a retry too early. */
export const RATE_LIMIT_MARGIN_MS = 2_000;

/** What decides the period of a session's pull request sync. */
export interface SyncPeriodInput {
  /** The host's state of the linked pull request; null when none is linked. */
  hostState: 'open' | 'closed' | 'merged' | null;
  /** True while any check is still running, even if another check failed. */
  checksPending: boolean;
  /** Mergeability of the linked pull request. */
  mergeability: Mergeability | null;
  /** True while an automatic fix prompt is in flight. */
  autoFixInFlight: boolean;
  /** True when the session ended (stopped, crashed or failed). */
  sessionEnded: boolean;
  /** Last activity of the session. */
  sessionActiveAt: Date;
  /** Last time the copy of the pull request changed; null when never. */
  changedAt: Date | null;
  /** The clock. */
  now: Date;
}

/**
 * Computes how long the sync waits before it reads a pull request again.
 *
 * @param input - The pull request's state, its session's activity and the clock.
 * @returns Milliseconds to wait, or null to stop: the pull request is closed
 *   or merged, or none is linked and the session ended.
 */
export function syncPeriodMs(input: SyncPeriodInput): number | null {
  const now = input.now.getTime();
  const sinceSession = now - input.sessionActiveAt.getTime();
  if (input.hostState === null) {
    if (input.sessionEnded) return null;
    return sinceSession <= DISCOVERY_ACTIVE_MS
      ? SYNC_PERIODS_MS.discoveryActive
      : SYNC_PERIODS_MS.discoveryIdle;
  }
  if (input.hostState !== 'open') return null;
  const sinceChange =
    input.changedAt === null ? Number.POSITIVE_INFINITY : now - input.changedAt.getTime();
  const sessionWorking = !input.sessionEnded && sinceSession <= RECENT_CHANGE_MS;
  if (
    input.checksPending ||
    input.autoFixInFlight ||
    sinceChange <= RECENT_CHANGE_MS ||
    sessionWorking ||
    (input.mergeability === 'unknown' && sinceChange <= MERGEABILITY_WAIT_MS)
  ) {
    return SYNC_PERIODS_MS.fast;
  }
  if (sinceChange <= WARM_MS || (!input.sessionEnded && sinceSession <= WARM_MS)) {
    return SYNC_PERIODS_MS.normal;
  }
  return SYNC_PERIODS_MS.quiet;
}

/**
 * Computes how long the sync waits after a failed read of the git host.
 *
 * @remarks
 * A rate limit waits until the host says it ends. A refused or blind
 * identity waits {@link ACCESS_BACKOFF_MS}: retrying sooner only spends
 * requests. Anything else (the host failed, the network, a timeout, an
 * answer that cannot be used) backs off exponentially from
 * {@link ERROR_BACKOFF_BASE_MS} to {@link ERROR_BACKOFF_MAX_MS}.
 *
 * @param kind - The failure's kind.
 * @param failures - Consecutive failures, this one included (1 or more).
 * @param retryAt - For a rate limit: when the host accepts calls again.
 * @param now - The clock.
 * @returns Milliseconds to wait.
 */
export function errorBackoffMs(
  kind: GitHostErrorKind | 'unusable',
  failures: number,
  retryAt: Date | null,
  now: Date,
): number {
  switch (kind) {
    case 'rate_limited': {
      const wait =
        retryAt === null ? RATE_LIMIT_DEFAULT_WAIT_MS : retryAt.getTime() - now.getTime();
      return Math.max(wait, 0) + RATE_LIMIT_MARGIN_MS;
    }
    case 'not_configured':
    case 'not_found':
    case 'unauthorized':
    case 'forbidden':
    case 'unusable':
      return ACCESS_BACKOFF_MS;
    case 'validation':
    case 'server':
    case 'transport':
    case 'timeout':
      return Math.min(
        ERROR_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(failures, 1) - 1, 16),
        ERROR_BACKOFF_MAX_MS,
      );
  }
}

/**
 * First wait before the sync looks again at a repository no source control
 * connection served, in milliseconds. Looking again asks no provider
 * anything: only the connections are read.
 */
export const UNSERVED_RETRY_BASE_MS = 60_000;

/** Longest wait before the sync looks again at a repository no connection served. */
export const UNSERVED_RETRY_MAX_MS = 60 * 60_000;

/**
 * Tells how long the sync waits before it looks again at a repository no
 * connection served: {@link UNSERVED_RETRY_BASE_MS}, doubling with each
 * look, up to {@link UNSERVED_RETRY_MAX_MS}. A dispatcher pass also makes
 * such a row due as soon as a connection serves it; this bound covers
 * whatever that pass could miss.
 *
 * @param looks - Consecutive looks that found no connection, the latest included.
 * @returns The wait in milliseconds.
 */
export function unservedRetryMs(looks: number): number {
  return Math.min(
    UNSERVED_RETRY_BASE_MS * 2 ** Math.min(Math.max(looks, 1) - 1, 16),
    UNSERVED_RETRY_MAX_MS,
  );
}
