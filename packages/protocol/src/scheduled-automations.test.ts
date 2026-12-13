import { describe, expect, it } from 'vitest';
import {
  AUTOMATION_PROMPT_SOURCE_KINDS,
  AUTOMATION_RUN_REASON_STATUS,
  AUTOMATION_RUN_REASONS,
  AutomationApiErrorSchema,
  AUTOMATION_ERROR_HTTP_STATUS,
  AutomationListQuerySchema,
  AutomationRunListQuerySchema,
  AutomationRunPageSchema,
  AutomationRunSchema,
  automationRunOutcome,
  AutomationSchema,
  CreateAutomationRequestSchema,
  CronExpressionSchema,
  cronMinIntervalMinutes,
  hasAutomationRunIntervalElapsed,
  MAX_AUTOMATION_NAME_LENGTH,
  parseCronExpression,
  parseServerMessage,
  parseSessionEvent,
  promptSourceLabel,
  PromptSourceSchema,
  RUNNER_CAPABILITIES,
  SchedulePreviewRequestSchema,
  SchedulePreviewSchema,
  type SessionEvent,
  TimeZoneSchema,
  UpdateAutomationRequestSchema,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const PROJECT = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e01';
const RUN = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ea1';
const PROMPT = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ea2';
const OTHER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ea3';
const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71';
const TS = '2026-12-12T09:00:00.000Z';

describe('parseCronExpression', () => {
  it('expands the subset field by field', () => {
    expect(parseCronExpression('0 9 * * 1-5')).toEqual({
      ok: true,
      fields: {
        minutes: [0],
        hours: [9],
        daysOfMonth: Array.from({ length: 31 }, (_, i) => i + 1),
        months: Array.from({ length: 12 }, (_, i) => i + 1),
        daysOfWeek: [1, 2, 3, 4, 5],
      },
    });
    const parsed = parseCronExpression('  */20  8-18/2 1,15 */3 0-7 ');
    expect(parsed.ok && parsed.fields).toEqual({
      minutes: [0, 20, 40],
      hours: [8, 10, 12, 14, 16, 18],
      daysOfMonth: [1, 15],
      months: [1, 4, 7, 10],
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    });
    const sunday = parseCronExpression('30 7 * * 7');
    expect(sunday.ok && sunday.fields.daysOfWeek).toEqual([0]);
  });

  it('refuses what the subset leaves out', () => {
    for (const expression of [
      '',
      '@daily',
      '0 9 * *',
      '0 0 9 * * *',
      '0 9 * * MON',
      '0 9 * JAN *',
      '0 9 ? * *',
      '0 9 L * *',
      '0 9 * * 5#2',
      '5/15 * * * *',
      '*/0 * * * *',
      '*/60 * * * *',
      '60 * * * *',
      '0 24 * * *',
      '0 0 0 * *',
      '0 0 * 13 *',
      '0 0 * * 8',
      '5-1 * * * *',
      '-1 * * * *',
      `${'0,'.repeat(60)}0 * * * *`,
    ]) {
      expect(parseCronExpression(expression).ok, expression).toBe(false);
    }
  });

  it('refuses a value two items give, as the scheduler does', () => {
    for (const expression of ['5,5 * * * *', '1-5,3 * * * *', '0 9 * * 0,7', '0 9 * * 0-3,2-4']) {
      expect(parseCronExpression(expression).ok, expression).toBe(false);
    }
    // One range may name Sunday twice.
    expect(parseCronExpression('0 9 * * 0-7').ok).toBe(true);
  });

  it('refuses a schedule that never runs, but not one a weekday saves', () => {
    expect(parseCronExpression('0 0 31 2 *')).toEqual({
      ok: false,
      error: 'This schedule never runs',
    });
    expect(parseCronExpression('0 0 30 2,4 *').ok).toBe(true);
    expect(parseCronExpression('0 0 29 2 *').ok).toBe(true);
    expect(parseCronExpression('0 0 31 2 1').ok).toBe(true);
  });

  it.each(['0-6', '0-7', '*/1'])(
    'accepts a restricted weekday field covering every day (%s)',
    (weekdays) => {
      expect(parseCronExpression(`0 9 31 2 ${weekdays}`)).toMatchObject({
        ok: true,
        fields: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6] },
      });
    },
  );
});

describe('cronMinIntervalMinutes', () => {
  const interval = (expression: string): number => {
    const parsed = parseCronExpression(expression);
    if (!parsed.ok) throw new Error(parsed.error);
    return cronMinIntervalMinutes(parsed.fields);
  };

  it('measures the shortest gap of a day, the night included', () => {
    expect(interval('0 9 * * *')).toBe(1440);
    expect(interval('*/15 * * * *')).toBe(15);
    expect(interval('0,50 * * * *')).toBe(10);
    expect(interval('0 9,21 * * *')).toBe(720);
    expect(interval('50 23 * * *')).toBe(1440);
    expect(interval('55 8 * * *')).toBe(1440);
    expect(interval('0 0,23 * * *')).toBe(60);
  });
});

describe('the schedule schemas', () => {
  it('accept schedules at least 15 minutes apart', () => {
    expect(CronExpressionSchema.parse(' 0 9 * * 1-5 ')).toBe('0 9 * * 1-5');
    expect(CronExpressionSchema.safeParse('*/15 * * * *').success).toBe(true);
    expect(CronExpressionSchema.safeParse('*/10 * * * *').success).toBe(false);
    expect(CronExpressionSchema.safeParse('* * * * *').success).toBe(false);
    const refused = CronExpressionSchema.safeParse('0 9 * * MON');
    expect(refused.success ? null : refused.error.issues[0]?.message).toBe(
      'Invalid day of week: "MON"',
    );
  });

  it('accept IANA time zones only', () => {
    for (const zone of ['Europe/Paris', 'UTC', 'America/Argentina/Salta', 'Etc/GMT+1']) {
      expect(TimeZoneSchema.safeParse(zone).success, zone).toBe(true);
    }
    for (const zone of ['', 'Mars/Olympus', 'Europe/Paris ', '+01:00', 'x'.repeat(65)]) {
      expect(TimeZoneSchema.safeParse(zone).success, zone).toBe(false);
    }
  });

  it('preview up to 10 runs, 5 by default', () => {
    const schedule = { cron: '0 9 * * *', timeZone: 'Europe/Paris' };
    expect(SchedulePreviewRequestSchema.parse({ schedule })).toEqual({ schedule, count: 5 });
    expect(SchedulePreviewRequestSchema.safeParse({ schedule, count: 11 }).success).toBe(false);
    expect(SchedulePreviewSchema.parse({ nextRuns: [TS] })).toEqual({ nextRuns: [TS] });
  });
});

describe('minimum interval between run starts', () => {
  it('measures elapsed time across the Paris spring-forward transition', () => {
    const schedule = { cron: '0,50 1,3 * * *', timeZone: 'Europe/Paris' };
    expect(SchedulePreviewRequestSchema.parse({ schedule }).schedule).toEqual(schedule);
    const lastStartedAt = '2027-03-28T00:50:00.000Z'; // 01:50 CET
    expect(hasAutomationRunIntervalElapsed(lastStartedAt, '2027-03-28T01:00:00.000Z')).toBe(false); // 03:00 CEST
    expect(hasAutomationRunIntervalElapsed(lastStartedAt, '2027-03-28T01:04:59.999Z')).toBe(false);
    expect(hasAutomationRunIntervalElapsed(lastStartedAt, '2027-03-28T01:05:00.000Z')).toBe(true);
    expect(hasAutomationRunIntervalElapsed(null, TS)).toBe(true);
  });
});

describe('automation requests', () => {
  const create = {
    name: ' Nightly triage ',
    schedule: { cron: '0 6 * * *', timeZone: 'Europe/Paris' },
    prompt: 'Trie les issues ouvertes de la nuit.',
  };

  it('create with inherited agent and enabled by default', () => {
    expect(CreateAutomationRequestSchema.parse(create)).toEqual({
      ...create,
      name: 'Nightly triage',
      agent: {},
      enabled: true,
    });
    expect(
      CreateAutomationRequestSchema.parse({ ...create, agent: { driver: 'codex', model: null } })
        .agent,
    ).toEqual({ driver: 'codex', model: null });
  });

  it('refuse a bad name, prompt, schedule or agent', () => {
    const bad = (patch: Record<string, unknown>) =>
      CreateAutomationRequestSchema.safeParse({ ...create, ...patch }).success;
    expect(bad({ name: '' })).toBe(false);
    expect(bad({ name: 'x'.repeat(MAX_AUTOMATION_NAME_LENGTH + 1) })).toBe(false);
    expect(bad({ prompt: ' ' })).toBe(false);
    expect(bad({ schedule: { cron: '*/5 * * * *', timeZone: 'UTC' } })).toBe(false);
    expect(bad({ schedule: { cron: '0 6 * * *', timeZone: 'Paris' } })).toBe(false);
    expect(bad({ agent: { effort: 'max' } })).toBe(false);
  });

  it('create on events, with the default filters and rate limit', () => {
    const { schedule: _schedule, ...rest } = create;
    expect(
      CreateAutomationRequestSchema.parse({ ...rest, event: { events: ['ci.failed'] } }),
    ).toEqual({
      ...rest,
      name: 'Nightly triage',
      event: { events: ['ci.failed'], branchPattern: null, providers: [], maxRunsPerHour: 4 },
      agent: {},
      enabled: true,
    });
  });

  it('refuse a request with no trigger, or with both', () => {
    const { schedule, ...rest } = create;
    const event = { events: ['pull_request.merged'] };
    expect(CreateAutomationRequestSchema.safeParse(rest).success).toBe(false);
    const both = CreateAutomationRequestSchema.safeParse({ ...rest, schedule, event });
    expect(both.error?.issues[0]?.message).toBe(
      'An automation has either a schedule or an event trigger',
    );
    expect(UpdateAutomationRequestSchema.safeParse({ schedule, event }).success).toBe(false);
    expect(UpdateAutomationRequestSchema.parse({ event }).event?.maxRunsPerHour).toBe(4);
  });

  it('update the fields given, at least one', () => {
    expect(UpdateAutomationRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateAutomationRequestSchema.parse({ enabled: false })).toEqual({ enabled: false });
    expect(UpdateAutomationRequestSchema.parse({ agent: {} })).toEqual({ agent: {} });
  });

  it('list by project, and page the runs', () => {
    expect(AutomationListQuerySchema.parse({})).toEqual({});
    expect(AutomationListQuerySchema.safeParse({ projectId: 'none' }).success).toBe(false);
    expect(AutomationRunListQuerySchema.parse({ limit: '5', before: RUN })).toEqual({
      limit: 5,
      before: RUN,
    });
    expect(AutomationRunListQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(AutomationRunListQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
  });

  it('refuse with a code', () => {
    const body = {
      statusCode: 409,
      error: 'Conflict',
      message: 'A run is in progress',
      code: 'run_in_progress',
    };
    expect(AutomationApiErrorSchema.parse(body)).toEqual(body);
  });
});

describe('automation runs', () => {
  const run = {
    id: RUN,
    automationId: ID,
    trigger: 'schedule',
    scheduledFor: TS,
    startedAt: TS,
    sessionId: SESSION,
    status: 'running',
    reason: null,
    message: null,
    finishedAt: null,
    event: null,
  };

  it('records a scheduled skip and exposes a 409 for a manual run during the minimum interval', () => {
    const skipped = {
      ...run,
      sessionId: null,
      status: 'skipped',
      reason: 'minimum_interval',
      finishedAt: TS,
    };
    expect(AutomationRunSchema.parse(skipped)).toEqual(skipped);
    expect(AUTOMATION_ERROR_HTTP_STATUS.run_too_soon).toBe(409);
    expect(
      AutomationApiErrorSchema.parse({
        statusCode: 409,
        error: 'Conflict',
        message: 'A run started less than 15 minutes ago',
        code: 'run_too_soon',
      }).code,
    ).toBe('run_too_soon');
  });

  it('parse at each status with the fields it needs', () => {
    expect(AutomationRunSchema.parse(run)).toEqual(run);
    const done = { ...run, finishedAt: TS };
    expect(AutomationRunSchema.parse({ ...done, status: 'succeeded' }).status).toBe('succeeded');
    expect(
      AutomationRunSchema.parse({
        ...done,
        status: 'skipped',
        reason: 'previous_run_active',
        sessionId: null,
      }).reason,
    ).toBe('previous_run_active');
    expect(
      AutomationRunSchema.parse({
        ...done,
        status: 'failed',
        reason: 'session_not_created',
        sessionId: null,
        message: 'At most 8 active sandboxes; stop a session first',
      }).message,
    ).toContain('sandboxes');
    expect(
      AutomationRunSchema.parse({ ...done, status: 'cancelled', reason: 'stopped' }).reason,
    ).toBe('stopped');
    expect(AutomationRunSchema.parse({ ...run, status: 'starting', sessionId: null }).status).toBe(
      'starting',
    );
  });

  it('refuse fields that contradict the status', () => {
    const refused = (patch: Record<string, unknown>) =>
      AutomationRunSchema.safeParse({ ...run, ...patch }).success;
    expect(refused({ finishedAt: TS })).toBe(false);
    expect(refused({ reason: 'stopped' })).toBe(false);
    expect(refused({ status: 'succeeded' })).toBe(false);
    expect(refused({ status: 'failed', finishedAt: TS })).toBe(false);
    expect(refused({ status: 'skipped', reason: 'stopped', finishedAt: TS })).toBe(false);
    for (const reason of AUTOMATION_RUN_REASONS) {
      expect(['skipped', 'failed', 'cancelled']).toContain(AUTOMATION_RUN_REASON_STATUS[reason]);
    }
  });

  it('name the event of an event run, and only of it', () => {
    const event = {
      id: 'pull_request.merged:github:acme/widgets#12',
      kind: 'pull_request.merged',
      occurredAt: TS,
      provider: 'github',
      branch: 'orch/fix/root',
      session: { id: SESSION, title: 'Fix the login' },
      pullRequest: {
        number: 12,
        url: 'https://github.com/acme/widgets/pull/12',
        title: 'Fix the login',
        headSha: null,
        baseBranch: 'main',
      },
      failingChecks: [],
      review: null,
      failedRun: null,
    };
    const evented = { ...run, trigger: 'event', event };
    expect(AutomationRunSchema.parse(evented)).toEqual(evented);
    expect(AutomationRunSchema.safeParse({ ...run, trigger: 'event' }).success).toBe(false);
    expect(AutomationRunSchema.safeParse({ ...run, event }).success).toBe(false);
    const limited = {
      ...evented,
      sessionId: null,
      status: 'skipped',
      reason: 'rate_limited',
      finishedAt: TS,
    };
    expect(AutomationRunSchema.parse(limited).reason).toBe('rate_limited');
  });

  it('keep parsing once the session they created was deleted', () => {
    // Deleting a session sets the run's sessionId to null; its history must still parse.
    const done = { ...run, sessionId: null, finishedAt: TS };
    expect(AutomationRunSchema.safeParse({ ...run, sessionId: null }).success).toBe(true);
    expect(AutomationRunSchema.safeParse({ ...done, status: 'succeeded' }).success).toBe(true);
    expect(
      AutomationRunSchema.safeParse({ ...done, status: 'failed', reason: 'turn_failed' }).success,
    ).toBe(true);
  });

  it('show on the automation and in pages', () => {
    const automation = {
      id: ID,
      projectId: PROJECT,
      name: 'Nightly triage',
      schedule: { cron: '0 6 * * *', timeZone: 'Europe/Paris' },
      prompt: 'Trie les issues.',
      agent: { driver: 'claude-code' },
      enabled: true,
      event: null,
      nextRunAt: TS,
      lastRun: run,
      createdAt: TS,
      updatedAt: TS,
    };
    expect(AutomationSchema.parse(automation)).toEqual(automation);
    const evented = {
      ...automation,
      schedule: null,
      event: {
        events: ['ci.failed'],
        branchPattern: null,
        providers: [],
        maxRunsPerHour: 4,
      },
      nextRunAt: null,
    };
    expect(AutomationSchema.parse(evented)).toEqual(evented);
    expect(
      AutomationSchema.parse({ ...automation, lastRun: null, nextRunAt: null }).lastRun,
    ).toBeNull();
    expect(AutomationRunPageSchema.parse({ runs: [run], hasMore: true }).hasMore).toBe(true);
  });
});

describe('the automation prompt source', () => {
  const source = { kind: 'automation', automationId: ID, runId: RUN, name: 'Nightly triage' };

  it('parses, labels the line, and needs its own capability', () => {
    expect(PromptSourceSchema.parse(source)).toEqual(source);
    expect(promptSourceLabel(PromptSourceSchema.parse(source))).toBe(
      'Scheduled run: Nightly triage',
    );
    expect(AUTOMATION_PROMPT_SOURCE_KINDS).toEqual(['automation']);
    expect(RUNNER_CAPABILITIES).toContain('automation.prompts');
    expect(PromptSourceSchema.safeParse({ ...source, name: '' }).success).toBe(false);
  });

  it('travels on session.prompt', () => {
    const message = {
      type: 'command',
      command: {
        kind: 'session.prompt',
        commandId: PROMPT,
        sessionId: SESSION,
        text: 'Trie les issues.',
        source,
      },
    };
    expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
  });
});

describe('automationRunOutcome', () => {
  let seq = 0;
  const e = (type: string, payload: unknown): SessionEvent =>
    parseSessionEvent({ seq: ++seq, type, payload, ts: TS });
  const base = (): SessionEvent[] => {
    seq = 0;
    return [
      e('session.created', {
        name: 'nightly-triage',
        repoUrl: null,
        driver: 'fake',
        sandboxId: ID,
      }),
      e('session.ready', { workdir: '/data/workspace', driver: 'fake', runnerVersion: '0.0.0' }),
      e('user.message', { commandId: PROMPT, text: 'Trie les issues.' }),
    ];
  };

  it('runs until the prompt turn ends, then follows its stop reason', () => {
    const events = base();
    expect(automationRunOutcome(events, PROMPT)).toEqual({ status: 'running' });
    events.push(e('turn.started', { turnId: 't-1', commandId: PROMPT }));
    expect(automationRunOutcome(events, PROMPT)).toEqual({ status: 'running' });
    const end = (stopReason: string) => [
      ...events,
      e('turn.completed', { turnId: 't-1', stopReason, usage: null }),
    ];
    expect(automationRunOutcome(end('end_turn'), PROMPT)).toEqual({ status: 'succeeded' });
    expect(automationRunOutcome(end('cancelled'), PROMPT)).toEqual({
      status: 'cancelled',
      reason: 'stopped',
    });
    expect(automationRunOutcome(end('error'), PROMPT)).toEqual({
      status: 'failed',
      reason: 'turn_failed',
    });
    expect(automationRunOutcome(end('max_tokens'), PROMPT)).toEqual({
      status: 'failed',
      reason: 'turn_failed',
    });
  });

  it('ignores the turns of other prompts, and starts prompts in order without commandId', () => {
    const events = base();
    events.push(e('user.message', { commandId: OTHER, text: 'Autre chose.' }));
    events.push(e('turn.started', { turnId: 't-1' }));
    events.push(e('turn.completed', { turnId: 't-1', stopReason: 'end_turn', usage: null }));
    expect(automationRunOutcome(events, OTHER)).toEqual({ status: 'running' });
    expect(automationRunOutcome(events, PROMPT)).toEqual({ status: 'succeeded' });
  });

  it('is cancelled by a dropped prompt or a stop, and failed by a crash', () => {
    expect(
      automationRunOutcome(
        [...base(), e('prompt.cancelled', { commandId: PROMPT, reason: 'user' })],
        PROMPT,
      ),
    ).toEqual({ status: 'cancelled', reason: 'stopped' });
    expect(
      automationRunOutcome(
        [...base(), e('session.detached', { reason: 'stop_requested' })],
        PROMPT,
      ),
    ).toEqual({ status: 'cancelled', reason: 'stopped' });
    expect(
      automationRunOutcome(
        [
          ...base(),
          e('session.crashed', {
            reason: 'oom_killed',
            exitCode: 137,
            oomKilled: true,
            message: 'OOM',
          }),
        ],
        PROMPT,
      ),
    ).toEqual({ status: 'failed', reason: 'session_failed' });
  });
});
