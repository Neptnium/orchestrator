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

/** Baseline mapping for statuses other than `provisioning` and `ready`. */
const BY_STATUS: Record<Exclude<SessionStatus, 'provisioning' | 'ready'>, SessionActivity> = {
  running: 'working',
  waiting_permission: 'needs_input',
  stopping: 'stopping',
  stopped: 'stopped',
  crashed: 'failed',
  failed: 'failed',
};

/**
 * While `provisioning`: event → [activity when the previous one was
 * `failed`, activity otherwise]. A fatal error means the driver could not
 * start (no `session.ready` follows).
 */
const WHEN_PROVISIONING: Record<string, [SessionActivity, SessionActivity]> = {
  none: ['failed', 'starting'],
  'session.ready': ['failed', 'starting'],
  'user.message': ['failed', 'starting'],
  'agent.error fatal': ['failed', 'failed'],
  'agent.error non-fatal': ['failed', 'starting'],
  'turn.completed end_turn': ['failed', 'starting'],
  'turn.completed cancelled': ['failed', 'starting'],
  'turn.completed max_tokens': ['failed', 'starting'],
  'turn.completed refusal': ['failed', 'starting'],
  'turn.completed error': ['failed', 'starting'],
};

/** While `ready`: event → [activity when the previous one was `failed`, activity otherwise]. */
const WHEN_READY: Record<string, [SessionActivity, SessionActivity]> = {
  none: ['failed', 'idle'],
  'session.ready': ['idle', 'idle'],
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
  it('has a row for every status, and every table every event', () => {
    expect([...Object.keys(BY_STATUS), 'provisioning', 'ready'].sort()).toEqual(
      [...SESSION_STATUSES].sort(),
    );
    expect(Object.keys(WHEN_PROVISIONING).sort()).toEqual(Object.keys(EVENTS).sort());
    expect(Object.keys(WHEN_READY).sort()).toEqual(Object.keys(EVENTS).sort());
  });

  it('follows the status outside provisioning and ready unless the agent failed or is blocked', () => {
    for (const [status, expected] of Object.entries(BY_STATUS)) {
      for (const previous of SESSION_ACTIVITIES) {
        for (const event of Object.values(EVENTS)) {
          const fatal = event?.type === 'agent.error' && event.payload.fatal;
          const observed =
            status === 'running' && (fatal || previous === 'failed')
              ? 'failed'
              : status === 'waiting_permission' && fatal
                ? 'failed'
                : status === 'waiting_permission' && previous === 'blocked'
                  ? 'blocked'
                  : expected;
          expect(nextSessionActivity(previous, status as SessionStatus, event)).toBe(observed);
        }
      }
    }
  });

  it.each([
    ['provisioning', WHEN_PROVISIONING],
    ['ready', WHEN_READY],
  ] as const)(
    'while %s, follows its table for every previous activity and event',
    (status, table) => {
      for (const [name, [afterFailed, otherwise]] of Object.entries(table)) {
        for (const previous of SESSION_ACTIVITIES) {
          const waiting =
            status === 'ready' &&
            previous === 'needs_input' &&
            ['none', 'user.message', 'agent.error non-fatal'].includes(name);
          const expected = waiting
            ? 'needs_input'
            : previous === 'failed'
              ? afterFailed
              : otherwise;
          expect(nextSessionActivity(previous, status, EVENTS[name] ?? null), name).toBe(expected);
        }
      }
    },
  );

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

  it('shows a driver that failed to start as failed, not starting (review: PR #8)', () => {
    // runAttach: the driver fails before session.ready, so the status stays provisioning.
    const log: EventBody[] = [
      {
        type: 'session.created',
        payload: { name: 'n', repoUrl: null, driver: 'codex', sandboxId: ID },
      },
      { type: 'workspace.ready', payload: { path: '/w', repoUrl: null, commit: null } },
      {
        type: 'agent.error',
        payload: {
          turnId: null,
          message: 'codex not found',
          code: 'driver_unavailable',
          fatal: true,
        },
      },
    ];
    expect(foldSessionActivity(log)).toEqual({ status: 'provisioning', activity: 'failed' });
    // Later events while still provisioning keep it failed.
    expect(foldSessionActivity([...log, EVENTS['user.message'] as EventBody])).toEqual({
      status: 'provisioning',
      activity: 'failed',
    });
    // A prompt then runs a turn that fails at once (driver_unavailable).
    expect(
      foldSessionActivity([
        ...log,
        EVENTS['user.message'] as EventBody,
        { type: 'turn.started', payload: { turnId: 't' } },
        error(true),
        completed('error'),
      ]),
    ).toEqual({ status: 'ready', activity: 'failed' });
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
