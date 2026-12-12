import {
  parseSessionEvent,
  type SessionEvent,
  type UsageMeter,
  type UsageReport,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { FIXTURE_NOW, fixtureId, fixtureTime } from '../../../../../test/fixtures/v2/shared/ids.ts';
import { usageScenarios } from '../../../../../test/fixtures/v2/session/panels/info/data.ts';
import { formatDay, formatSoon } from './format';
import { currentUsage, sharedMeterLine, usageMeterRows, usageNote } from './usage-view';

const NOW = Date.parse(FIXTURE_NOW);
const PARIS = 'Europe/Paris';

/**
 * The Claude Code report of a usage scenario.
 *
 * @param scenario - Scenario name.
 * @returns The report.
 */
function claude(scenario: keyof typeof usageScenarios): UsageReport {
  const report = usageScenarios[scenario].find((entry) => entry.driver === 'claude-code');
  if (report === undefined) throw new Error(`No Claude Code report in ${scenario}`);
  return report;
}

/**
 * The rows of a scenario's meters at the fixtures' "now", in Paris.
 *
 * @param scenario - Scenario name.
 * @returns The rows.
 */
function rows(scenario: keyof typeof usageScenarios) {
  return usageMeterRows(claude(scenario).meters, NOW, PARIS);
}

describe('usage meter rows', () => {
  it('draws V2WorkerInfo.html: two weekly meters under pace, day 6 of 7', () => {
    const [weekly, model] = rows('under-pace');
    expect(weekly).toMatchObject({
      title: 'Weekly',
      used: '10% used',
      reset: 'Resets Sat 19:00',
      tick: 'Now: day 6 of 7',
      description: 'Weekly: 10% used, now day 6 of 7',
      view: { tone: 'under_pace', color: 'blue', fillPercent: 10 },
    });
    expect(weekly?.view.nowPercent).toBeCloseTo(75, 5);
    expect(model).toMatchObject({
      title: 'Weekly · Fable',
      description: 'Weekly, Fable: 5% used, now day 6 of 7',
    });
    expect(usageNote(rows('under-pace'), NOW, PARIS)).toBeNull();
    expect(sharedMeterLine(rows('under-pace'), false)).toEqual({
      tick: true,
      text: 'Now: day 6 of 7',
      reset: false,
    });
    expect(sharedMeterLine(rows('under-pace'), true)).toEqual({
      tick: true,
      text: 'Now: day 6 of 7 · both reset Sat 19:00',
      reset: true,
    });
  });

  it('turns orange ahead of pace and says when the limit comes', () => {
    const [weekly, model] = rows('ahead-of-pace');
    expect(weekly?.view).toMatchObject({ tone: 'ahead_of_pace', color: 'orange' });
    expect(weekly?.tick).toBe('Now: day 3 of 7');
    expect(model?.view.tone).toBe('under_pace');
    expect(usageNote(rows('ahead-of-pace'), NOW, PARIS)).toEqual({
      hue: 'orange',
      text: 'Weekly: at this pace you hit the limit tomorrow',
    });
  });

  it('turns red from 90 % and warns until the reset', () => {
    const [weekly, model] = rows('critical');
    expect(weekly?.view).toMatchObject({ tone: 'critical', color: 'red' });
    expect(model?.view).toMatchObject({ tone: 'ahead_of_pace', color: 'orange' });
    expect(usageNote(rows('critical'), NOW, PARIS)).toEqual({
      hue: 'red',
      text: 'Weekly: big prompts may be cut off until Sun 13:00',
    });
  });

  it('says "unknown" when the driver reported no percentage, and draws nothing', () => {
    const [weekly, burst] = rows('unknown');
    expect(weekly).toMatchObject({
      title: 'Weekly',
      used: 'unknown',
      reset: null,
      tick: null,
      description: 'Weekly: usage unknown',
      view: { tone: 'unknown', color: null, fillPercent: null, nowPercent: null },
    });
    // No window: the driver's own label names it.
    expect(burst?.title).toBe('Burst limit');
    expect(sharedMeterLine(rows('unknown'), true)).toBeNull();
  });

  it('hides a reading whose window already reset', () => {
    const shown = rows('expired');
    expect(shown.map((row) => row.title)).toEqual(['5-hour']);
    expect(shown[0]).toMatchObject({ tick: 'Now: hour 4 of 5', reset: 'Resets today 03:00' });
  });

  it('writes a shared reset time even when there is no tick to share', () => {
    const meter: UsageMeter = {
      meterId: 'weekly',
      label: 'Weekly limit',
      model: null,
      windowSeconds: null,
      usedPercent: 35,
      resetsAt: fixtureTime(120 + 42 * 60),
      status: 'ok',
    };
    const shown = usageMeterRows([meter], NOW, PARIS);
    expect(shown[0]?.tick).toBeNull();
    expect(sharedMeterLine(shown, true)).toEqual({
      tick: false,
      text: 'Resets Sat 19:00',
      reset: true,
    });
    // Inline, each row has its reset column: nothing to write under them.
    expect(sharedMeterLine(shown, false)).toBeNull();
  });

  it('draws a known percentage without a tick when the window is unknown', () => {
    const [weekly] = rows('unpaced');
    expect(weekly).toMatchObject({
      title: 'Weekly limit',
      used: '35% used',
      reset: null,
      tick: null,
      view: { tone: 'unpaced', color: 'blue', fillPercent: 35, nowPercent: null },
    });
  });

  it('says the limit is reached when the driver says so', () => {
    const meter: UsageMeter = {
      meterId: 'five_hour',
      label: null,
      model: null,
      windowSeconds: 5 * 3600,
      usedPercent: 104,
      resetsAt: fixtureTime(150),
      status: 'exceeded',
    };
    const shown = usageMeterRows([meter], NOW, PARIS);
    expect(shown[0]).toMatchObject({
      used: '104% used',
      view: { tone: 'critical', fillPercent: 100 },
    });
    expect(usageNote(shown, NOW, PARIS)).toEqual({
      hue: 'red',
      text: 'Limit reached until today 01:30',
    });
  });
});

describe('currentUsage', () => {
  /** This session, and two others that reported usage. */
  const THIS = { id: fixtureId(2, 401), driver: 'codex' as const };
  const OTHER = fixtureId(2, 402);
  const ANOTHER = fixtureId(2, 403);

  /**
   * A `usage.updated` event of the session.
   *
   * @param seq - Seq.
   * @param ts - Time.
   * @param driver - Driver reporting.
   * @param usedPercent - The weekly meter's percentage.
   * @param accountLabel - The account it names.
   * @returns The event.
   */
  function usageEvent(
    seq: number,
    ts: string,
    driver: 'claude-code' | 'codex',
    usedPercent: number,
    accountLabel: string | null = 'you@example.com',
  ): SessionEvent {
    return parseSessionEvent({
      seq,
      ts,
      type: 'usage.updated',
      payload: {
        driver,
        accountLabel,
        planLabel: null,
        meters: [{ ...claude('under-pace').meters[0], usedPercent }],
      },
    });
  }

  /**
   * A Codex report of one account, as `GET /api/usage` lists it.
   *
   * @param accountLabel - The account.
   * @param sessionId - Session whose runner reported it.
   * @param minute - Minutes after the fixtures' epoch at which it was reported.
   * @param usedPercent - The weekly meter's percentage.
   * @returns The report.
   */
  function codexReport(
    accountLabel: string,
    sessionId: string,
    minute: number,
    usedPercent: number,
  ): UsageReport {
    return {
      ...claude('under-pace'),
      driver: 'codex',
      accountLabel,
      sessionId,
      reportedAt: fixtureTime(minute),
      meters: [{ ...claude('under-pace').meters[0]!, usedPercent }],
    };
  }

  it('takes the report of the session driver when it has one account', () => {
    const reading = currentUsage(usageScenarios['under-pace'], null, {
      id: OTHER,
      driver: 'codex',
    });
    expect(reading?.meters[1]?.model).toBe('GPT-6.2');
  });

  it('prefers the session stream reading when it is newer', () => {
    const session = { id: OTHER, driver: 'claude-code' as const };
    const newer = usageEvent(40, fixtureTime(119), 'claude-code', 42);
    const older = usageEvent(30, fixtureTime(100), 'claude-code', 7);
    const reports = usageScenarios['under-pace'];
    expect(currentUsage(reports, [older, newer], session)?.meters[0]?.usedPercent).toBe(42);
    // The report (3 minutes before "now") is newer than this event.
    expect(currentUsage(reports, [older], session)?.meters[0]?.usedPercent).toBe(10);
  });

  it("takes the report of the account the session's own reading names", () => {
    // Two Codex accounts, listed by account; the other one reported last.
    const reports = [
      codexReport('work@example.com', OTHER, 119, 80),
      codexReport('you@example.com', ANOTHER, 117, 10),
    ];
    const own = usageEvent(5, fixtureTime(110), 'codex', 42);
    const reading = currentUsage(reports, [own], THIS);
    expect(reading?.accountLabel).toBe('you@example.com');
    // That account's report is newer than the session's own reading.
    expect(reading?.meters[0]?.usedPercent).toBe(10);
    // No report of that account: the session's own reading, never the other account's.
    const alone = currentUsage([reports[0]!], [own], THIS);
    expect(alone).toMatchObject({ accountLabel: 'you@example.com' });
    expect(alone?.meters[0]?.usedPercent).toBe(42);
  });

  it('prefers the report this session made before its reading arrives', () => {
    const reports = [
      codexReport('work@example.com', OTHER, 119, 80),
      codexReport('you@example.com', THIS.id, 117, 10),
    ];
    expect(currentUsage(reports, [], THIS)?.accountLabel).toBe('you@example.com');
  });

  it('picks no account when several match the driver and none is the session', () => {
    const reports = [
      codexReport('work@example.com', OTHER, 119, 80),
      codexReport('you@example.com', ANOTHER, 117, 10),
    ];
    expect(currentUsage(reports, [], THIS)).toBeNull();
    // A reading that names no account cannot choose either: its own reading.
    const unnamed = usageEvent(5, fixtureTime(110), 'codex', 42, null);
    expect(currentUsage(reports, [unnamed], THIS)?.meters[0]?.usedPercent).toBe(42);
  });

  it('ignores the readings of another driver, and has none without any', () => {
    const codex = usageEvent(3, fixtureTime(110), 'codex', 50);
    expect(currentUsage(null, [codex], { id: OTHER, driver: 'claude-code' })).toBeNull();
    expect(currentUsage(undefined, null, { id: OTHER, driver: 'claude-code' })).toBeNull();
    expect(currentUsage(null, [codex], THIS)?.meters[0]?.usedPercent).toBe(50);
  });
});

describe('dates of the meters', () => {
  it('writes a reset as today, a weekday within the week, else a date', () => {
    expect(formatSoon(Date.parse('2026-12-11T14:00:00Z'), NOW, PARIS)).toBe('today 15:00');
    expect(formatSoon(Date.parse('2026-12-13T12:00:00Z'), NOW, PARIS)).toBe('Sun 13:00');
    expect(formatSoon(Date.parse('2026-12-24T18:00:00Z'), NOW, PARIS)).toBe('24 Dec 19:00');
  });

  it('names the day the limit comes', () => {
    expect(formatDay(Date.parse('2026-12-11T14:00:00Z'), NOW, PARIS)).toBe('today at 15:00');
    expect(formatDay(Date.parse('2026-12-12T09:00:00Z'), NOW, PARIS)).toBe('tomorrow');
    expect(formatDay(Date.parse('2026-12-15T09:00:00Z'), NOW, PARIS)).toBe('on Tuesday');
  });
});
