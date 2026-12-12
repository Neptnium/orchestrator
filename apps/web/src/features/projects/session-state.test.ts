import { SessionSummarySchema, type SessionSummary } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { FIXTURE_NOW, fixtureTime, workerBySlug, workers } from '../../../test/fixtures/v2';
import { agoLabel, sessionDisplayState, sidebarOrder } from './session-state';

/**
 * A copy of a fixture session with some fields changed.
 *
 * @param slug - Fixture slug.
 * @param changes - Fields to change.
 * @returns The session, parsed.
 */
function changed(slug: string, changes: Partial<SessionSummary>): SessionSummary {
  return SessionSummarySchema.parse({ ...workerBySlug(slug).summary, ...changes });
}

describe('sessionDisplayState', () => {
  it("draws SPEC's workers with their board state, in its hue and icon", () => {
    expect(
      workers.map((fixture) => {
        const state = sessionDisplayState(fixture.summary);
        return [fixture.slug, state.label, state.tone, state.icon];
      }),
    ).toEqual([
      ['elf-run', 'Working', 'blue', 'spinner'],
      ['star-trails', 'Awaiting review', 'orange', 'circle'],
      ['christmas-bauble', 'Approved', 'green', 'check'],
      ['cropped-out', 'Working', 'blue', 'spinner'],
      ['speed-trap', 'Checks running', 'idle', 'spinner'],
      ['reindeer-tracker', 'Fixing CI failures', 'pink', 'spinner'],
      ['santa-badge', 'Working', 'blue', 'spinner'],
      ['toy-debug-port', 'Needs your input', 'orange', 'message'],
      ['sleigh-bus', 'Awaiting review', 'orange', 'circle'],
      // Not on a board (project-less): its activity.
      ['challenge-list', 'Idle', 'idle', 'circle'],
    ]);
    // The SPEC table's state and hue agree.
    for (const fixture of workers) {
      const state = sessionDisplayState(fixture.summary);
      expect([state.label, state.tone]).toEqual([fixture.state, fixture.tone]);
    }
  });

  it('uses the activity off the board: archived, orchestrator, failed, stopped', () => {
    expect(sessionDisplayState(workerBySlug('gift-wrap').summary).label).toBe('Idle');
    expect(sessionDisplayState(changed('elf-run', { role: 'orchestrator' })).icon).toBe('spinner');
    expect(
      sessionDisplayState(changed('challenge-list', { activity: 'failed', status: 'failed' })),
    ).toEqual({ label: 'Failed', tone: 'red', icon: 'failed' });
    expect(sessionDisplayState(changed('elf-run', { activity: 'stopped' })).icon).toBe('stopped');
  });
});

describe('sidebarOrder', () => {
  it('puts pinned sessions first, the most recently pinned on top, then newest first', () => {
    const sessions = [
      changed('elf-run', { pinnedAt: fixtureTime(100) }),
      workerBySlug('star-trails').summary,
      changed('christmas-bauble', { pinnedAt: FIXTURE_NOW }),
      workerBySlug('sleigh-bus').summary,
    ];
    expect(sidebarOrder(sessions).map((session) => session.name)).toEqual([
      'christmas-bauble',
      'elf-run',
      'challenge-ideas',
      'star-trails',
    ]);
  });
});

describe('agoLabel', () => {
  it('adds "ago" except to "now"', () => {
    expect(agoLabel('7m')).toBe('7m ago');
    expect(agoLabel('now')).toBe('now');
  });
});
