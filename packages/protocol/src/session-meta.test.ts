import { describe, expect, it } from 'vitest';
import {
  type EventBody,
  foldSessionActivity,
  INITIAL_SESSION_ACTIVITY,
  nextSessionActivity,
  SESSION_ACTIVITIES,
  SESSION_STATUSES,
  type SessionActivity,
  SessionActivitySchema,
  SessionRoleSchema,
  sessionDisplayTitle,
  type SessionStatus,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const completed = (stopReason: 'end_turn' | 'cancelled' | 'max_tokens' | 'refusal' | 'error') =>
  ({ type: 'turn.completed', payload: { turnId: 't', stopReason, usage: null } }) as EventBody;
const error = (fatal: boolean) =>
  ({
    type: 'agent.error',
    payload: { turnId: null, message: 'm', code: null, fatal },
  }) as EventBody;

/** Representative events, by name. */
const EVENTS: Record<string, EventBody | null> = {
  none: null,
  'session.ready': {
    type: 'session.ready',
    payload: { workdir: '/w', driver: 'fake', runnerVersion: '0' },
  },
  'user.message': { type: 'user.message', payload: { commandId: ID, text: 'x' } },
  'agent.error fatal': error(true),
  'agent.error non-fatal': error(false),
  'turn.completed end_turn': completed('end_turn'),
  'turn.completed cancelled': completed('cancelled'),
  'turn.completed max_tokens': completed('max_tokens'),
  'turn.completed refusal': completed('refusal'),
  'turn.completed error': completed('error'),
};

/** Statuses other than `ready` decide the activity alone. */
const BY_STATUS: Record<Exclude<SessionStatus, 'ready'>, SessionActivity> = {
  provisioning: 'starting',
  running: 'working',
  waiting_permission: 'needs_input',
  stopping: 'stopping',
  stopped: 'stopped',
  crashed: 'failed',
  failed: 'failed',
};

/** While `ready`: event → [activity when the previous one was `failed`, activity otherwise]. */
const WHEN_READY: Record<string, [SessionActivity, SessionActivity]> = {
  none: ['failed', 'idle'],
  'session.ready': ['failed', 'idle'],
  'user.message': ['failed', 'idle'],
  'agent.error fatal': ['failed', 'failed'],
  'agent.error non-fatal': ['failed', 'idle'],
  'turn.completed end_turn': ['idle', 'idle'],
  'turn.completed cancelled': ['idle', 'idle'],
  'turn.completed max_tokens': ['idle', 'idle'],
  'turn.completed refusal': ['idle', 'idle'],
  'turn.completed error': ['failed', 'failed'],
};

describe('nextSessionActivity', () => {
  it('has a row for every status', () => {
    expect([...Object.keys(BY_STATUS), 'ready'].sort()).toEqual([...SESSION_STATUSES].sort());
  });

  it('follows the status alone outside ready, for every previous activity and event', () => {
    for (const [status, expected] of Object.entries(BY_STATUS)) {
      for (const previous of SESSION_ACTIVITIES) {
        for (const event of Object.values(EVENTS)) {
          expect(nextSessionActivity(previous, status as SessionStatus, event)).toBe(expected);
        }
      }
    }
  });

  it('while ready, follows the table for every previous activity and event', () => {
    for (const [name, [afterFailed, otherwise]] of Object.entries(WHEN_READY)) {
      for (const previous of SESSION_ACTIVITIES) {
        const expected = previous === 'failed' ? afterFailed : otherwise;
        expect(nextSessionActivity(previous, 'ready', EVENTS[name] ?? null), name).toBe(expected);
      }
    }
  });

  it('folds a log: failure lasts until the next turn starts', () => {
    const log: EventBody[] = [
      {
        type: 'session.created',
        payload: { name: 'n', repoUrl: null, driver: 'fake', sandboxId: ID },
      },
      EVENTS['session.ready'] as EventBody,
      EVENTS['user.message'] as EventBody,
      { type: 'turn.started', payload: { turnId: 't' } },
      completed('error'),
      EVENTS['user.message'] as EventBody,
    ];
    expect(foldSessionActivity(log.slice(0, 1))).toEqual({
      status: 'provisioning',
      activity: INITIAL_SESSION_ACTIVITY,
    });
    expect(foldSessionActivity(log.slice(0, 4)).activity).toBe('working');
    expect(foldSessionActivity(log)).toEqual({ status: 'ready', activity: 'failed' });
    const retried = foldSessionActivity([
      ...log,
      { type: 'turn.started', payload: { turnId: 't2' } },
      completed('end_turn'),
    ]);
    expect(retried).toEqual({ status: 'ready', activity: 'idle' });
    expect(foldSessionActivity([]).activity).toBe(INITIAL_SESSION_ACTIVITY);
  });

  it('applies a status set without an event (stop request)', () => {
    expect(nextSessionActivity('working', 'stopping', null)).toBe('stopping');
  });
});

describe('session metadata schemas', () => {
  it('validates roles and activities', () => {
    expect(SessionRoleSchema.options).toEqual(['worker', 'orchestrator', 'reviewer']);
    expect(SessionRoleSchema.safeParse('admin').success).toBe(false);
    expect(SessionActivitySchema.safeParse('ready').success).toBe(false);
  });

  it('shows the title, or the name without one', () => {
    expect(sessionDisplayTitle({ title: 'OSINT easy', name: 'elf-run' })).toBe('OSINT easy');
    expect(sessionDisplayTitle({ title: null, name: 'elf-run' })).toBe('elf-run');
  });
});
