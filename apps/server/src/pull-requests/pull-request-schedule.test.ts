import { describe, expect, it } from 'vitest';
import {
  ACCESS_BACKOFF_MS,
  ERROR_BACKOFF_BASE_MS,
  ERROR_BACKOFF_MAX_MS,
  errorBackoffMs,
  RATE_LIMIT_DEFAULT_WAIT_MS,
  RATE_LIMIT_MARGIN_MS,
  SYNC_PERIODS_MS,
  type SyncPeriodInput,
  syncPeriodMs,
  UNSERVED_RETRY_BASE_MS,
  UNSERVED_RETRY_MAX_MS,
  unservedRetryMs,
} from './pull-request-schedule.js';

const now = new Date('2026-12-12T10:00:00Z');
const ago = (ms: number): Date => new Date(now.getTime() - ms);
const MINUTE = 60_000;

/** A quiet, open pull request of a session that has been idle for hours. */
function input(overrides: Partial<SyncPeriodInput> = {}): SyncPeriodInput {
  return {
    hostState: 'open',
    checksPending: false,
    mergeability: 'mergeable',
    autoFixInFlight: false,
    sessionEnded: false,
    sessionActiveAt: ago(180 * MINUTE),
    changedAt: ago(180 * MINUTE),
    now,
    ...overrides,
  };
}

describe('syncPeriodMs', () => {
  it('stops once the pull request is closed or merged', () => {
    expect(syncPeriodMs(input({ hostState: 'closed' }))).toBeNull();
    expect(syncPeriodMs(input({ hostState: 'merged' }))).toBeNull();
    // Whatever else is going on.
    expect(syncPeriodMs(input({ hostState: 'merged', checksPending: true }))).toBeNull();
  });

  it('reads often while checks run', () => {
    expect(syncPeriodMs(input({ checksPending: true }))).toBe(SYNC_PERIODS_MS.fast);
  });

  it('reads often right after a change, then less, then rarely', () => {
    expect(syncPeriodMs(input({ changedAt: ago(MINUTE) }))).toBe(SYNC_PERIODS_MS.fast);
    expect(syncPeriodMs(input({ changedAt: ago(10 * MINUTE) }))).toBe(SYNC_PERIODS_MS.normal);
    expect(syncPeriodMs(input({ changedAt: ago(31 * MINUTE) }))).toBe(SYNC_PERIODS_MS.quiet);
    expect(syncPeriodMs(input({ changedAt: null }))).toBe(SYNC_PERIODS_MS.quiet);
  });

  it('reads often while the session works: a push is likely', () => {
    expect(syncPeriodMs(input({ sessionActiveAt: ago(30_000) }))).toBe(SYNC_PERIODS_MS.fast);
    expect(syncPeriodMs(input({ sessionActiveAt: ago(10 * MINUTE) }))).toBe(SYNC_PERIODS_MS.normal);
    // A session that ended pushes nothing more: its last event does not count.
    expect(syncPeriodMs(input({ sessionActiveAt: ago(30_000), sessionEnded: true }))).toBe(
      SYNC_PERIODS_MS.quiet,
    );
  });

  it('reads often while an automatic fix is in flight', () => {
    expect(syncPeriodMs(input({ autoFixInFlight: true }))).toBe(SYNC_PERIODS_MS.fast);
  });

  it('waits for the host to compute mergeability, for a while', () => {
    expect(syncPeriodMs(input({ mergeability: 'unknown', changedAt: ago(5 * MINUTE) }))).toBe(
      SYNC_PERIODS_MS.fast,
    );
    expect(syncPeriodMs(input({ mergeability: 'unknown', changedAt: ago(11 * MINUTE) }))).toBe(
      SYNC_PERIODS_MS.normal,
    );
    expect(syncPeriodMs(input({ mergeability: 'unknown' }))).toBe(SYNC_PERIODS_MS.quiet);
  });

  it('keeps following the open pull request of a session that ended', () => {
    expect(syncPeriodMs(input({ sessionEnded: true }))).toBe(SYNC_PERIODS_MS.quiet);
    expect(syncPeriodMs(input({ sessionEnded: true, checksPending: true }))).toBe(
      SYNC_PERIODS_MS.fast,
    );
  });

  it('looks for a pull request while the session lives, more often while it is active', () => {
    const none = { hostState: null, mergeability: null } as const;
    expect(syncPeriodMs(input({ ...none, sessionActiveAt: ago(MINUTE) }))).toBe(
      SYNC_PERIODS_MS.discoveryActive,
    );
    expect(syncPeriodMs(input({ ...none }))).toBe(SYNC_PERIODS_MS.discoveryIdle);
    expect(syncPeriodMs(input({ ...none, sessionEnded: true }))).toBeNull();
  });
});

describe('errorBackoffMs', () => {
  it('waits until a rate limit ends, with a margin', () => {
    const retryAt = new Date(now.getTime() + 10 * MINUTE);
    expect(errorBackoffMs('rate_limited', 1, retryAt, now)).toBe(
      10 * MINUTE + RATE_LIMIT_MARGIN_MS,
    );
    // The number of failures does not shorten or lengthen it.
    expect(errorBackoffMs('rate_limited', 7, retryAt, now)).toBe(
      10 * MINUTE + RATE_LIMIT_MARGIN_MS,
    );
    expect(errorBackoffMs('rate_limited', 1, null, now)).toBe(
      RATE_LIMIT_DEFAULT_WAIT_MS + RATE_LIMIT_MARGIN_MS,
    );
    expect(errorBackoffMs('rate_limited', 1, ago(MINUTE), now)).toBe(RATE_LIMIT_MARGIN_MS);
  });

  it('backs off exponentially for a host that fails, up to a ceiling', () => {
    for (const kind of ['server', 'transport', 'timeout', 'validation'] as const) {
      expect(errorBackoffMs(kind, 1, null, now)).toBe(ERROR_BACKOFF_BASE_MS);
      expect(errorBackoffMs(kind, 2, null, now)).toBe(2 * ERROR_BACKOFF_BASE_MS);
      expect(errorBackoffMs(kind, 4, null, now)).toBe(8 * ERROR_BACKOFF_BASE_MS);
      expect(errorBackoffMs(kind, 10, null, now)).toBe(ERROR_BACKOFF_MAX_MS);
      expect(errorBackoffMs(kind, 10_000, null, now)).toBe(ERROR_BACKOFF_MAX_MS);
      expect(errorBackoffMs(kind, 0, null, now)).toBe(ERROR_BACKOFF_BASE_MS);
    }
  });

  it('waits long when retrying cannot help', () => {
    for (const kind of [
      'not_found',
      'unauthorized',
      'forbidden',
      'unusable',
      'not_configured',
    ] as const) {
      expect(errorBackoffMs(kind, 1, null, now)).toBe(ACCESS_BACKOFF_MS);
      expect(errorBackoffMs(kind, 9, null, now)).toBe(ACCESS_BACKOFF_MS);
    }
  });
});

describe('unservedRetryMs', () => {
  it('waits a minute, doubling with each look, up to an hour', () => {
    expect(unservedRetryMs(1)).toBe(UNSERVED_RETRY_BASE_MS);
    expect(unservedRetryMs(2)).toBe(2 * UNSERVED_RETRY_BASE_MS);
    expect(unservedRetryMs(6)).toBe(32 * UNSERVED_RETRY_BASE_MS);
    expect(unservedRetryMs(7)).toBe(UNSERVED_RETRY_MAX_MS);
    expect(unservedRetryMs(500)).toBe(UNSERVED_RETRY_MAX_MS);
    expect(unservedRetryMs(0)).toBe(UNSERVED_RETRY_BASE_MS);
  });
});
