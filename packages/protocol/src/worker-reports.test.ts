import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deriveBoardPlacement } from './board.js';
import { RunnerMessageSchema } from './runner.js';
import { foldSessionActivity } from './session-meta.js';
import { WorkerReportInputSchema } from './worker-reports.js';

describe('worker updates', () => {
  it('parses a durable report frame with a bounded wait and an HTTPS PR', () => {
    const event = {
      type: 'worker.report',
      seq: 2,
      ts: '2026-12-18T18:00:00Z',
      payload: {
        id: randomUUID(),
        state: 'waiting',
        note: 'Checks are running',
        prUrl: 'https://example.com/team/app/pull/42',
        waitingForMs: 60_000,
      },
    };
    const frame = { type: 'worker.update', sessionId: randomUUID(), event };
    expect(RunnerMessageSchema.parse(frame)).toEqual(frame);
    expect(
      WorkerReportInputSchema.safeParse({ state: 'waiting', waitingForMs: 86_400_000 }).success,
    ).toBe(true);
    expect(
      WorkerReportInputSchema.safeParse({ state: 'waiting', waitingForMs: 86_400_001 }).success,
    ).toBe(false);
    expect(WorkerReportInputSchema.safeParse({ state: 'done', waitingForMs: 60_000 }).success).toBe(
      false,
    );
  });

  it('keeps waiting for instructions across reports and resumes on a real turn', () => {
    const events = [
      {
        type: 'session.ready',
        payload: { workdir: '/workspace', driver: 'fake', runnerVersion: '1' },
      },
      { type: 'worker.activity', payload: { state: 'waiting_input' } },
      { type: 'worker.report', payload: { id: randomUUID(), state: 'checkpoint' } },
    ] as const;
    expect(foldSessionActivity(events)).toEqual({ status: 'ready', activity: 'needs_input' });
    expect(
      foldSessionActivity([
        ...events,
        { type: 'turn.started', payload: { turnId: 'next', commandId: randomUUID() } },
      ]).activity,
    ).toBe('working');
  });

  it.each(['blocked', 'disconnected'] as const)('prioritizes %s on a board card', (activity) => {
    expect(
      deriveBoardPlacement({ role: 'worker', archived: false, activity, pullRequest: null })?.state,
    ).toBe(activity);
  });

  it('distinguishes a driver crash from a graceful detach', () => {
    const ready = {
      type: 'session.ready',
      payload: { workdir: '/workspace', driver: 'fake', runnerVersion: '1' },
    } as const;
    expect(
      foldSessionActivity([
        ready,
        { type: 'worker.activity', payload: { state: 'exited', exitReason: 'detached' } },
      ]).activity,
    ).toBe('stopping');
    expect(
      foldSessionActivity([
        ready,
        { type: 'worker.activity', payload: { state: 'exited', exitReason: 'driver_error' } },
      ]).activity,
    ).toBe('failed');
  });
});
