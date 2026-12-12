import type { ProjectSnapshot } from '@app/protocol';
import type { MockApiOptions, SessionStreamFixture, StreamFrame } from './contracts.ts';
import { fixtureContributions } from './discovery.ts';

/**
 * Session status snapshots and events for the mock EventSource, by session id.
 *
 * @returns Streams contributed by the discovered fixture modules.
 */
export function sessionStreams(): Record<string, SessionStreamFixture> {
  const streams: Record<string, SessionStreamFixture> = {};
  for (const fixture of fixtureContributions) Object.assign(streams, fixture.sessionStreams?.());
  return streams;
}

/**
 * Project snapshots for the mock EventSource, by scope.
 *
 * @param options - Fixture scenario.
 * @returns Snapshots contributed by the discovered fixture modules.
 */
export function projectStreams(
  options: Readonly<MockApiOptions> = { authenticated: true },
): Record<string, ProjectSnapshot> {
  const snapshots: Record<string, ProjectSnapshot> = {};
  for (const fixture of fixtureContributions) {
    Object.assign(snapshots, fixture.projectStreams?.(options));
  }
  return snapshots;
}

/**
 * Replay feature-specific streams for a mock scenario.
 *
 * @param options - Authenticated fixture scenario.
 * @returns Named frames by stream path.
 */
export function eventStreams(options: MockApiOptions): Record<string, readonly StreamFrame[]> {
  const streams: Record<string, readonly StreamFrame[]> = {};
  for (const fixture of fixtureContributions)
    Object.assign(streams, fixture.eventStreams?.(options));
  return streams;
}
