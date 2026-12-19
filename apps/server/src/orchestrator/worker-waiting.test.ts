import type { EventBody } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import {
  type FoldedEvent,
  foldWorkerWait,
  INITIAL_WORKER_FOLD,
  type WorkerFoldState,
  type WorkerWait,
} from './worker-waiting.js';

const ready: EventBody = {
  type: 'session.ready',
  payload: { workdir: '/w', driver: 'fake', runnerVersion: 't' },
};
const started = (turnId: string): EventBody => ({ type: 'turn.started', payload: { turnId } });
const completed = (turnId: string, stopReason: 'end_turn' | 'error' = 'end_turn'): EventBody => ({
  type: 'turn.completed',
  payload: { turnId, stopReason, usage: null },
});
const requested = (requestId: string): EventBody => ({
  type: 'permission.requested',
  payload: {
    turnId: 't1',
    requestId,
    toolCallId: null,
    title: 'Run ls',
    description: null,
    options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
  },
});
const resolved = (requestId: string): EventBody => ({
  type: 'permission.resolved',
  payload: { turnId: 't1', requestId, decision: 'allow', optionId: 'allow', source: 'user' },
});
const error = (fatal: boolean): EventBody => ({
  type: 'agent.error',
  payload: { turnId: null, message: 'boom', code: null, fatal },
});
const text: EventBody = {
  type: 'assistant.delta',
  payload: { turnId: 't1', messageId: 'm1', text: 'x' },
};

/** Numbers bodies from the seq after `state`. */
function after(state: WorkerFoldState, bodies: EventBody[]): FoldedEvent[] {
  return bodies.map((body, index) => ({ ...body, seq: state.checkedSeq + index + 1 }));
}

/** Folds one pass of events from a state. */
function fold(bodies: EventBody[], state: WorkerFoldState = INITIAL_WORKER_FOLD) {
  return foldWorkerWait(state, null, after(state, bodies));
}

describe('foldWorkerWait', () => {
  it('does not report a worker that becomes idle because its agent started', () => {
    const { state, wait } = fold([ready]);
    expect(state).toMatchObject({ checkedSeq: 1, status: 'ready', activity: 'idle' });
    expect(wait).toBeNull();
  });

  it('reports idle after a turn, at the event that ended it', () => {
    const { state, wait } = fold([ready, started('t1'), text, completed('t1')]);
    expect(state).toMatchObject({ checkedSeq: 4, status: 'ready', activity: 'idle' });
    expect(wait).toMatchObject({ reason: 'idle', event: { seq: 4, type: 'turn.completed' } });
  });

  it('keeps the idle fallback when the worker then reports that it needs instructions', () => {
    const first = fold([ready, started('t1'), completed('t1')]);
    const activity: EventBody = { type: 'worker.activity', payload: { state: 'waiting_input' } };
    const next = after(first.state, [activity]);
    const continued = foldWorkerWait(first.state, first.wait, next);
    expect(continued.state.activity).toBe('needs_input');
    expect(continued.wait).toMatchObject({
      reason: 'idle',
      event: { type: 'turn.completed', seq: 3 },
    });
    expect(foldWorkerWait(first.state, null, next).wait).toBeNull();
  });

  it('reports the turn lost to recovery once the worker is ready again', () => {
    const recovering: EventBody = {
      type: 'session.recovering',
      payload: { lastStoredSeq: 2, message: 'The runner lost its buffer.' },
    };
    const first = fold([ready, started('t1'), recovering]);
    expect(first.wait).toBeNull();
    const resumed = fold([ready], first.state);
    expect(resumed.wait).toMatchObject({
      reason: 'failed',
      event: { seq: 4, type: 'session.ready' },
    });
    expect(fold([ready, started('t1'), recovering, ready])).toEqual(resumed);
    expect(fold([text], resumed.state).wait).toBeNull();
  });

  it('reports a permission request once, however many wait', () => {
    const first = fold([ready, started('t1'), requested('r1')]);
    expect(first.wait).toMatchObject({
      reason: 'needs_input',
      event: { seq: 3, payload: { requestId: 'r1' } },
    });
    // A second request while one waits changes nothing: nothing new to report.
    expect(fold([requested('r2')], first.state).wait).toBeNull();
    // Folded in one pass, the wait is still the one of the first request.
    const both = fold([ready, started('t1'), requested('r1'), requested('r2')]);
    expect(both.wait).toMatchObject({ event: { seq: 3 } });
    const one = fold([resolved('r1'), resolved('unknown')], both.state);
    expect(one.state.activity).toBe('needs_input');
    expect(fold([resolved('r2')], one.state).state.activity).toBe('working');
  });

  it('forgets a wait the worker left, and reports the one it is in', () => {
    const working = fold([ready, started('t1'), requested('r1'), resolved('r1'), text]);
    expect(working.state.activity).toBe('working');
    expect(working.wait).toBeNull();
    const again = fold([requested('r2')], working.state);
    expect(again.wait).toMatchObject({ reason: 'needs_input', event: { seq: 6 } });
  });

  it('reports a failure of a turn and of the session, once', () => {
    expect(fold([ready, started('t1'), completed('t1', 'error')]).wait).toMatchObject({
      reason: 'failed',
      event: { seq: 3 },
    });
    expect(fold([ready, error(true)]).wait).toMatchObject({ reason: 'failed', event: { seq: 2 } });
    // The driver could not start: no `session.ready` ever comes.
    expect(fold([error(true)]).wait).toMatchObject({ reason: 'failed' });
    // An error that is not fatal changes nothing.
    expect(fold([ready, started('t1'), error(false)]).wait).toBeNull();
    // The session ends after its turn failed: still failed, so nothing new.
    const failed = fold([ready, started('t1'), completed('t1', 'error')]);
    const ended = fold(
      [{ type: 'session.failed', payload: { reason: 'protocol_error', message: 'x' } }],
      failed.state,
    );
    expect(ended.state).toMatchObject({ status: 'failed', activity: 'failed' });
    expect(ended.wait).toBeNull();
    // A session that dies while it works is a failure.
    const crashed = fold([
      ready,
      started('t1'),
      {
        type: 'session.crashed',
        payload: { reason: 'oom_killed', exitCode: 137, oomKilled: true, message: 'killed' },
      },
    ]);
    expect(crashed.wait).toMatchObject({ reason: 'failed', event: { type: 'session.crashed' } });
  });

  it('does not report a worker that stopped', () => {
    const { state, wait } = fold([
      ready,
      started('t1'),
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
      { type: 'session.stopped', payload: { reason: 'user' } },
    ]);
    expect(state).toMatchObject({ status: 'stopped', activity: 'stopped' });
    expect(wait).toBeNull();
  });

  it('gives the same answer in one pass or page by page', () => {
    const bodies = [
      ready,
      started('t1'),
      requested('r1'),
      resolved('r1'),
      completed('t1'),
      started('t2'),
      text,
      completed('t2', 'error'),
    ];
    const whole = fold(bodies);
    for (let size = 1; size <= bodies.length; size++) {
      let state = INITIAL_WORKER_FOLD;
      let wait: WorkerWait | null = null;
      for (let from = 0; from < bodies.length; from += size) {
        ({ state, wait } = foldWorkerWait(
          state,
          wait,
          after(state, bodies.slice(from, from + size)),
        ));
      }
      expect({ state, wait }, `pages of ${size.toString()}`).toEqual(whole);
    }
    expect(whole.wait).toMatchObject({ reason: 'failed', event: { seq: 8 } });
  });
});
