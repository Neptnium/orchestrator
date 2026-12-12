/**
 * Deterministic UUID (version 4 layout) for fixtures, so screenshots and
 * tests are stable.
 *
 * @param scope - 1 for users, 2 for sessions, 3 for sandboxes, 4 for commands,
 *   5 for projects.
 * @param n - Index within the scope.
 * @returns A valid UUID such as `00000002-0000-4000-8000-000000000003`.
 */
export function fixtureId(scope: number, n: number): string {
  const head = scope.toString(16).padStart(8, '0');
  const tail = n.toString(16).padStart(12, '0');
  return `${head}-0000-4000-8000-${tail}`;
}

/** Base time of the fixtures: 10 December 2026, 22:00 UTC. */
export const FIXTURE_EPOCH = Date.UTC(2026, 11, 10, 22, 0, 0);

/**
 * ISO timestamp some minutes after {@link FIXTURE_EPOCH}.
 *
 * @param minutes - Minutes after the epoch.
 * @param seconds - Extra seconds.
 * @returns The timestamp, in UTC.
 */
export function fixtureTime(minutes: number, seconds = 0): string {
  return new Date(FIXTURE_EPOCH + (minutes * 60 + seconds) * 1000).toISOString();
}

/** Minutes after {@link FIXTURE_EPOCH} at which the samples' "now" is. */
export const FIXTURE_NOW_MINUTES = 120;

/** The samples' "now" (epoch + 2 h), so relative times ("5m ago") are stable. */
export const FIXTURE_NOW = fixtureTime(FIXTURE_NOW_MINUTES);
