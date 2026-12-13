import type { AutomationEvent } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { describeEventTrigger, describeRunTrigger, describeSchedule } from './format';

describe('schedule wording', () => {
  it.each([
    ['0 6 * * *', 'At 06:00 daily'],
    ['0 9 * * 1-5', 'At 09:00 on weekdays'],
    ['*/15 * * * *', 'Every 15 minutes'],
    ['0 */6 * * *', 'Every 6 hours'],
    ['0 14 12 1,3 5', 'At 14:00 on days 12 of the month or Fri in Jan, Mar'],
    ['0 10 * * 7', 'At 10:00 on Sun'],
    ['0 9 12 * 0-6', 'At 09:00 daily'],
    ['0 9 1-31 * 1-5', 'At 09:00 daily'],
    ['0 9 31 2 0-6', 'At 09:00 in Feb'],
    ['@daily', 'Custom schedule'],
  ])('describes %s', (cron, description) => {
    expect(describeSchedule(cron)).toBe(description);
  });
});

describe('event wording', () => {
  const run = {
    id: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ea1',
    automationId: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ea0',
    scheduledFor: '2026-12-12T09:00:00.000Z',
    startedAt: '2026-12-12T09:00:01.000Z',
    sessionId: null,
    status: 'running',
    reason: null,
    message: null,
    finishedAt: null,
  } as const;
  const event: AutomationEvent = {
    id: 'ci.failed:github:acme/widgets#12:sha',
    kind: 'ci.failed',
    occurredAt: '2026-12-12T09:00:00.000Z',
    provider: 'github',
    branch: 'orch/fix/root',
    session: { id: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71', title: 'Fix the login' },
    pullRequest: { number: 12, url: null, title: null, headSha: null, baseBranch: null },
    failingChecks: [],
    review: null,
    failedRun: null,
  };

  it('describes a trigger by its events and filters', () => {
    expect(
      describeEventTrigger({
        events: ['ci.failed', 'pull_request.merged'],
        branchPattern: null,
        providers: [],
        maxRunsPerHour: 1,
      }),
    ).toEqual({
      events: 'On CI failed, Pull request merged',
      filters: 'Any branch · any provider · at most 1 run an hour',
    });
    expect(
      describeEventTrigger({
        events: ['session.failed'],
        branchPattern: 'orch/**',
        providers: ['github', 'gitlab'],
        maxRunsPerHour: 4,
      }).filters,
    ).toBe('Branches orch/** · GitHub or GitLab · at most 4 runs an hour');
  });

  it('names what started a run', () => {
    expect(describeRunTrigger({ ...run, trigger: 'schedule', event: null })).toBe('Scheduled');
    expect(describeRunTrigger({ ...run, trigger: 'manual', event: null })).toBe('Manual');
    expect(describeRunTrigger({ ...run, trigger: 'event', event })).toBe('CI failed · #12');
    expect(
      describeRunTrigger({
        ...run,
        trigger: 'event',
        event: { ...event, kind: 'session.failed', pullRequest: null },
      }),
    ).toBe('Session failed · Fix the login');
    expect(
      describeRunTrigger({
        ...run,
        trigger: 'event',
        event: {
          ...event,
          kind: 'automation.run_failed',
          session: null,
          branch: null,
          pullRequest: null,
          failedRun: {
            automationId: run.automationId,
            runId: run.id,
            name: 'Nightly triage',
            reason: 'turn_failed',
            message: null,
          },
        },
      }),
    ).toBe('Automation run failed · Nightly triage');
  });
});
