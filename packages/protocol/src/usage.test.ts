import { describe, expect, it } from 'vitest';
import {
  parseEventPayload,
  USAGE_CRITICAL_PERCENT,
  USAGE_METER_TONE_COLORS,
  USAGE_METER_TONES,
  type UsageMeter,
  UsageMeterSchema,
  type UsageMeterTone,
  usageMeterView,
  UsageReportSchema,
  usageWindowLabel,
} from './index.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';

/** Friday 18 December 2026, 19:00 UTC: the weekly reset of the examples. */
const RESET = '2026-12-18T19:00:00.000Z';
const RESET_MS = Date.parse(RESET);
const START_MS = RESET_MS - WEEK * 1000;

/**
 * Time at a given share of the example week.
 *
 * @param percent - Elapsed share of the window, in percent.
 * @returns Epoch milliseconds.
 */
const at = (percent: number): number => START_MS + (WEEK * 1000 * percent) / 100;

const weekly: UsageMeter = {
  meterId: 'seven_day',
  label: 'Weekly limit',
  model: null,
  windowSeconds: WEEK,
  usedPercent: 8,
  resetsAt: RESET,
  status: 'ok',
};

describe('usage meter schema', () => {
  it('accepts a full meter, and one where every value is unknown', () => {
    expect(UsageMeterSchema.parse(weekly)).toEqual(weekly);
    const unknown = {
      meterId: 'm',
      label: null,
      model: null,
      windowSeconds: null,
      usedPercent: null,
      resetsAt: null,
      status: null,
    };
    expect(UsageMeterSchema.parse(unknown)).toEqual(unknown);
  });

  it('accepts usage above 100 % (the provider reports overuse)', () => {
    expect(UsageMeterSchema.parse({ ...weekly, usedPercent: 104.5 }).usedPercent).toBe(104.5);
  });

  it.each([
    ['a negative percentage', { usedPercent: -1 }],
    ['an infinite percentage', { usedPercent: Infinity }],
    ['a percentage as text', { usedPercent: '8' }],
    ['a zero window', { windowSeconds: 0 }],
    ['a fractional window', { windowSeconds: 1.5 }],
    ['a reset without time zone', { resetsAt: '2026-12-18T19:00:00' }],
    ['an unknown status', { status: 'throttled' }],
    ['an empty id', { meterId: '' }],
    ['a missing value (absence must be explicit)', { usedPercent: undefined }],
  ])('rejects %s', (_, change) => {
    expect(UsageMeterSchema.safeParse({ ...weekly, ...change }).success).toBe(false);
  });

  it('validates the usage.updated payload and the report DTO', () => {
    const snapshot = {
      driver: 'codex',
      accountLabel: 'you@example.com',
      planLabel: 'plus',
      meters: [weekly, { ...weekly, meterId: 'fable', model: 'Fable', usedPercent: 5 }],
    };
    expect(parseEventPayload('usage.updated', snapshot)).toEqual(snapshot);
    const empty = { driver: 'fake', accountLabel: null, planLabel: null, meters: [] };
    expect(parseEventPayload('usage.updated', empty)).toEqual(empty);
    expect(() => parseEventPayload('usage.updated', { ...empty, driver: 'gpt' })).toThrow();
    expect(() =>
      parseEventPayload('usage.updated', { ...empty, accountLabel: undefined }),
    ).toThrow();
    expect(() =>
      parseEventPayload('usage.updated', { ...empty, meters: Array(33).fill(weekly) }),
    ).toThrow();
    const report = { ...snapshot, sessionId: ID, reportedAt: RESET };
    expect(UsageReportSchema.parse(report)).toEqual(report);
    expect(UsageReportSchema.safeParse({ ...report, sessionId: 's1' }).success).toBe(false);
  });
});

describe('usageWindowLabel', () => {
  it.each([
    [WEEK, 'Weekly'],
    [DAY, 'Daily'],
    [2 * DAY, '2-day'],
    [30 * DAY, '30-day'],
    [5 * HOUR, '5-hour'],
    [HOUR, '1-hour'],
    [90 * 60, '90-minute'],
    [61, null],
    [0, null],
    [-HOUR, null],
    [1.5, null],
    [null, null],
  ])('%j seconds is %j', (seconds, label) => {
    expect(usageWindowLabel(seconds)).toBe(label);
  });
});

describe('usageMeterView: colour', () => {
  it('gives every tone a colour family, red/orange/blue or none', () => {
    expect(Object.keys(USAGE_METER_TONE_COLORS).sort()).toEqual([...USAGE_METER_TONES].sort());
    expect(USAGE_CRITICAL_PERCENT).toBe(90);
  });

  // [used %, elapsed %, tone]
  it.each<[number, number, UsageMeterTone]>([
    [0, 0, 'under_pace'],
    [0, 50, 'under_pace'],
    [8, 85, 'under_pace'],
    [50, 50, 'under_pace'],
    [50.1, 50, 'ahead_of_pace'],
    [64, 35, 'ahead_of_pace'],
    [1, 0, 'ahead_of_pace'],
    [89.9, 50, 'ahead_of_pace'],
    [89.9, 95, 'under_pace'],
    [90, 95, 'critical'],
    [90, 10, 'critical'],
    [93, 70, 'critical'],
    [100, 99, 'critical'],
    [130, 99, 'critical'],
  ])('%j %% used at %j %% of the week is %s', (used, elapsed, tone) => {
    const view = usageMeterView({ ...weekly, usedPercent: used }, at(elapsed));
    expect(view.tone).toBe(tone);
    expect(view.color).toBe(USAGE_METER_TONE_COLORS[tone]);
    expect(view.nowPercent).toBeCloseTo(elapsed, 6);
    expect(view.fillPercent).toBe(Math.min(used, 100));
  });

  it('shows unknown, without fill or marker, when the used percentage is unknown', () => {
    for (const usedPercent of [null, Number.NaN, -1]) {
      expect(usageMeterView({ ...weekly, usedPercent }, at(50))).toEqual({
        tone: 'unknown',
        color: null,
        fillPercent: null,
        nowPercent: null,
        period: null,
        limitReachedAt: null,
      });
    }
  });

  it('shows an expired reading like unknown once the window reset', () => {
    for (const now of [RESET_MS, RESET_MS + 1, RESET_MS + WEEK * 1000]) {
      const view = usageMeterView(weekly, now);
      expect(view.tone).toBe('expired');
      expect(view.color).toBeNull();
      expect(view.fillPercent).toBeNull();
      expect(view.nowPercent).toBeNull();
    }
    expect(usageMeterView({ ...weekly, usedPercent: null }, RESET_MS).tone).toBe('expired');
  });

  it('has no pace without a window length or a reset time (blue, red from 90 %)', () => {
    const cases: [Partial<UsageMeter>, number, string][] = [
      [{ windowSeconds: null }, 50, 'unpaced'],
      [{ resetsAt: null }, 50, 'unpaced'],
      [{ resetsAt: 'not a date' }, 50, 'unpaced'],
      [{ windowSeconds: null, resetsAt: null }, 89, 'unpaced'],
      [{ windowSeconds: null }, 90, 'critical'],
      [{ resetsAt: null }, 120, 'critical'],
    ];
    for (const [change, used, tone] of cases) {
      const view = usageMeterView({ ...weekly, ...change, usedPercent: used }, at(50));
      expect(view.tone).toBe(tone);
      expect(view.color).toBe(tone === 'critical' ? 'red' : 'blue');
      expect(view.fillPercent).toBe(Math.min(used, 100));
      expect(view.nowPercent).toBeNull();
      expect(view.period).toBeNull();
      expect(view.limitReachedAt).toBeNull();
    }
  });

  it('clamps "now" to the start when the clock is before the window', () => {
    const view = usageMeterView({ ...weekly, usedPercent: 0 }, START_MS - 60_000);
    expect(view.nowPercent).toBe(0);
    expect(view.tone).toBe('under_pace');
    expect(view.period).toEqual({ unit: 'day', current: 1, total: 7 });
  });
});

describe('usageMeterView: the design examples', () => {
  it('under pace: 8 % used on day 6 of 7', () => {
    const now = START_MS + 5.25 * DAY * 1000;
    expect(usageMeterView(weekly, now)).toEqual({
      tone: 'under_pace',
      color: 'blue',
      fillPercent: 8,
      nowPercent: 75,
      period: { unit: 'day', current: 6, total: 7 },
      limitReachedAt: null,
    });
  });

  it('ahead of pace: 64 % used on day 3 of 7, limit reached before the reset', () => {
    const now = START_MS + 2.5 * DAY * 1000;
    const view = usageMeterView({ ...weekly, usedPercent: 64 }, now);
    expect(view.tone).toBe('ahead_of_pace');
    expect(view.color).toBe('orange');
    expect(view.period).toEqual({ unit: 'day', current: 3, total: 7 });
    // 2.5 days for 64 %: 100 % after 2.5 × 100 / 64 = 3.90625 days.
    expect(view.limitReachedAt).toBe(START_MS + 3.90625 * DAY * 1000);
    expect(new Date(view.limitReachedAt ?? 0).toISOString()).toBe('2026-12-15T16:45:00.000Z');
  });

  it('nearly out: 93 % used on day 5 of 7 is red', () => {
    const view = usageMeterView({ ...weekly, usedPercent: 93 }, START_MS + 4.5 * DAY * 1000);
    expect(view.tone).toBe('critical');
    expect(view.color).toBe('red');
    expect(view.period).toEqual({ unit: 'day', current: 5, total: 7 });
  });
});

describe('usageMeterView: period and projection', () => {
  // [window seconds, elapsed seconds, period]
  it.each([
    [WEEK, 0, { unit: 'day', current: 1, total: 7 }],
    [WEEK, DAY - 1, { unit: 'day', current: 1, total: 7 }],
    [WEEK, DAY, { unit: 'day', current: 2, total: 7 }],
    [WEEK, WEEK - 1, { unit: 'day', current: 7, total: 7 }],
    [DAY, HOUR, { unit: 'day', current: 1, total: 1 }],
    [5 * HOUR, 0, { unit: 'hour', current: 1, total: 5 }],
    [5 * HOUR, 2.5 * HOUR, { unit: 'hour', current: 3, total: 5 }],
    [90 * 60, 60, null],
  ])('a %j s window after %j s is %j', (windowSeconds, elapsed, period) => {
    const resetsAt = new Date(RESET_MS).toISOString();
    const now = RESET_MS - windowSeconds * 1000 + elapsed * 1000;
    const view = usageMeterView({ usedPercent: 1, windowSeconds, resetsAt }, now);
    expect(view.period).toEqual(period);
  });

  // [used %, elapsed %, limit reached at elapsed %]
  it.each([
    [50, 25, 50],
    [64, 32, 50],
    [20, 10, 50],
    [99, 98, 9800 / 99],
    [95, 99, null],
    [50, 50, null],
    [10, 50, null],
    [0, 50, null],
    [100, 50, null],
    [120, 50, null],
    [50, 0, null],
  ])('%j %% used at %j %% reaches the limit at %j %%', (used, elapsed, reached) => {
    const view = usageMeterView({ ...weekly, usedPercent: used }, at(elapsed));
    expect(view.limitReachedAt).toBe(reached === null ? null : Math.round(at(reached)));
  });
});
