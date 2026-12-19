import {
  usageMeterView,
  usageWindowLabel,
  type AgentDriverId,
  type Me,
  type SessionDetail,
  type SessionEvent,
  type UsageMeter,
  type UsageMeterView,
  type UsageReport,
} from '@app/protocol';
import { formatDay, formatSoon } from './format';

/*
 * The account and its usage meters (SPEC.md "Usage meter with pace marker",
 * V2Panels.html "Usage meters with the pace marker" and "Compact, in the
 * side panel"). Fill, tick, colour, period and pace come from the protocol's
 * `usageMeterView`; this file names the meters, writes their texts and picks
 * the reading to show.
 */

/** The reading the panel shows: the last usage snapshot of the session's driver. */
export interface UsageReading {
  /** The account as the driver names it, or null when not reported. */
  accountLabel: string | null;
  /** The account's plan, or null. */
  planLabel: string | null;
  /** The meters, in display order. */
  meters: readonly UsageMeter[];
  /** When it was reported. */
  reportedAt: string;
}

/** The session whose account the usage is shown for. */
export interface UsageSessionInput {
  /** Session id, to recognise the reports its runner made. */
  id: string;
  /** Its driver. */
  driver: AgentDriverId;
}

/**
 * Picks the newest usage reading of the session's account: the report of
 * `GET /api/usage` for that account, or the last `usage.updated` of this
 * session's stream, whichever is newer.
 *
 * @remarks
 * The server lists one report per driver and account, so a driver can have
 * several (two Codex accounts). The session's own reading names its account,
 * and only that account's report can replace it. Before any reading of the
 * session, a report its runner made is the session's; else the only report
 * of the driver; with several accounts and none of them the session's, none
 * is picked rather than an arbitrary account. A reading that names no account
 * is compared with no report but the session's own.
 *
 * @param reports - `GET /api/usage`, or null/undefined when unknown (loading, no such route).
 * @param events - The session's events in seq order, or null when not available.
 * @param session - The session: its id and driver.
 * @returns The reading, or null when nothing is known of the session's account.
 */
export function currentUsage(
  reports: readonly UsageReport[] | null | undefined,
  events: readonly SessionEvent[] | null,
  session: UsageSessionInput,
): UsageReading | null {
  let live: UsageReading | null = null;
  const latest = events?.findLast(
    (event) => event.type === 'usage.updated' && event.payload.driver === session.driver,
  );
  if (latest?.type === 'usage.updated') {
    const { accountLabel, planLabel, meters } = latest.payload;
    live = { accountLabel, planLabel, meters, reportedAt: latest.ts };
  }
  const ofDriver = (reports ?? []).filter((entry) => entry.driver === session.driver);
  const own = ofDriver.find((entry) => entry.sessionId === session.id);
  const report =
    live === null
      ? (own ?? (ofDriver.length === 1 ? ofDriver[0] : undefined))
      : live.accountLabel === null
        ? own
        : ofDriver.find((entry) => entry.accountLabel === live.accountLabel);
  if (report === undefined) return live;
  if (live !== null && Date.parse(live.reportedAt) >= Date.parse(report.reportedAt)) return live;
  const { accountLabel, planLabel, meters, reportedAt } = report;
  return { accountLabel, planLabel, meters, reportedAt };
}

/** One meter as the panel draws it. */
export interface UsageMeterRow {
  /** The meter's id. */
  key: string;
  /** Title: the window ("Weekly"), with the model ("Weekly · Fable"). */
  title: string;
  /** Fill, tick, colour, period and pace, from the protocol. */
  view: UsageMeterView;
  /** "10% used", or "unknown". */
  used: string;
  /** "Resets Sat 19:00", or null when the reset time is unknown. */
  reset: string | null;
  /** The tick's label ("Now: day 6 of 7"), or null without a tick. */
  tick: string | null;
  /** Accessible name of the meter ("Weekly, Fable: 10% used, now day 6 of 7"). */
  description: string;
  /** Reset time in epoch milliseconds, or null. */
  resetsAt: number | null;
  /** The driver's judgement. */
  status: UsageMeter['status'];
}

/**
 * Names a meter: its window, else the driver's label, with its model.
 *
 * @param meter - The meter.
 * @param separator - Between window and model: " · " on screen, ", " when read aloud.
 * @returns The title.
 */
function meterTitle(meter: UsageMeter, separator: string): string {
  const window = usageWindowLabel(meter.windowSeconds) ?? meter.label ?? 'Usage';
  return meter.model === null ? window : `${window}${separator}${meter.model}`;
}

/**
 * Builds the rows of the meters, leaving out the expired ones (their window
 * already reset, so the reading says nothing about the current one).
 *
 * @param meters - The reading's meters.
 * @param now - Current time, in epoch milliseconds.
 * @param timeZone - Time zone of the reset times; the browser's by default.
 * @returns The rows, in the reading's order.
 */
export function usageMeterRows(
  meters: readonly UsageMeter[],
  now: number,
  timeZone?: string,
): UsageMeterRow[] {
  return meters.flatMap((meter) => {
    const view = usageMeterView(meter, now);
    if (view.tone === 'expired') return [];
    const resetsAt = meter.resetsAt === null ? Number.NaN : Date.parse(meter.resetsAt);
    const percent = view.tone === 'unknown' ? null : meter.usedPercent;
    const used = percent === null ? 'unknown' : `${String(Math.round(percent))}% used`;
    const tick =
      view.period !== null
        ? `${view.period.unit} ${String(view.period.current)} of ${String(view.period.total)}`
        : view.nowPercent !== null
          ? `${String(Math.round(view.nowPercent))}% through`
          : null;
    const spoken = percent === null ? 'usage unknown' : used;
    return [
      {
        key: meter.meterId,
        title: meterTitle(meter, ' · '),
        view,
        used,
        reset: Number.isFinite(resetsAt) ? `Resets ${formatSoon(resetsAt, now, timeZone)}` : null,
        tick: tick === null ? null : `Now: ${tick}`,
        description: `${meterTitle(meter, ', ')}: ${spoken}${tick === null ? '' : `, now ${tick}`}`,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
        status: meter.status,
      },
    ];
  });
}

/** A sentence under the meters: the limit is near, or comes before the reset. */
export interface UsageNote {
  /** Hue of the sentence's icon. */
  hue: 'orange' | 'red';
  /** The sentence. */
  text: string;
}

/**
 * The most pressing sentence about the meters, if any: a limit reached, a
 * meter in the red ("Big prompts may be cut off until Fri 19:00"), else the
 * earliest limit coming before its reset at the current pace ("At this pace
 * you hit the limit on Thursday", from `usageMeterView`'s `limitReachedAt`).
 *
 * @param rows - The shown meters.
 * @param now - Current time, in epoch milliseconds.
 * @param timeZone - Time zone of the days and times; the browser's by default.
 * @returns The sentence, or null when every meter is fine.
 */
export function usageNote(
  rows: readonly UsageMeterRow[],
  now: number,
  timeZone?: string,
): UsageNote | null {
  const named = (row: UsageMeterRow, text: string): string =>
    rows.length > 1 ? `${row.title}: ${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
  const until = (row: UsageMeterRow): string =>
    row.resetsAt === null ? '' : ` until ${formatSoon(row.resetsAt, now, timeZone)}`;
  const reached = rows.find(
    (row) => row.status === 'exceeded' || (row.view.fillPercent ?? 0) >= 100,
  );
  if (reached !== undefined) {
    return { hue: 'red', text: named(reached, `Limit reached${until(reached)}`) };
  }
  const critical = rows.find((row) => row.view.tone === 'critical');
  if (critical !== undefined) {
    return { hue: 'red', text: named(critical, `Big prompts may be cut off${until(critical)}`) };
  }
  let pacing: { row: UsageMeterRow; at: number } | null = null;
  for (const row of rows) {
    const at = row.view.limitReachedAt;
    if (at !== null && (pacing === null || at < pacing.at)) pacing = { row, at };
  }
  if (pacing === null) return null;
  const day = formatDay(pacing.at, now, timeZone);
  return { hue: 'orange', text: named(pacing.row, `At this pace you hit the limit ${day}`) };
}

/** The line written once under the meters, from {@link sharedMeterLine}. */
export interface SharedMeterLine {
  /** True when it starts with the tick's label (drawn after a small tick). */
  tick: boolean;
  /** The text ("Now: day 6 of 7 · both reset Sat 19:00", "Resets Sat 19:00"). */
  text: string;
  /** True when it carries the reset time, so the rows leave theirs out. */
  reset: boolean;
}

/**
 * What every shown meter shares, written once under them: the tick's label
 * ("Now: day 6 of 7") and, in the phone layout (no reset column), the reset
 * time, also when there is no tick.
 *
 * @param rows - The shown meters.
 * @param withReset - Whether to add the shared reset time.
 * @returns The line, or null when the meters share neither.
 */
export function sharedMeterLine(
  rows: readonly UsageMeterRow[],
  withReset: boolean,
): SharedMeterLine | null {
  const shared = (values: readonly (string | null)[]): string | null =>
    new Set(values).size === 1 ? (values[0] ?? null) : null;
  const tick = shared(rows.map((row) => row.tick));
  const reset = withReset ? shared(rows.map((row) => row.reset)) : null;
  if (tick === null && reset === null) return null;
  const subject = rows.length === 1 ? 'resets' : rows.length === 2 ? 'both reset' : 'all reset';
  const resetText = reset?.replace(/^Resets/, subject) ?? null;
  const text =
    tick === null
      ? `${(resetText ?? '').charAt(0).toUpperCase()}${(resetText ?? '').slice(1)}`
      : resetText === null
        ? tick
        : `${tick} · ${resetText}`;
  return { tick: tick !== null, text, reset: reset !== null };
}

/**
 * Tells whether a viewer may see the plan limits of a session's account.
 *
 * @remarks
 * The account and its meters (a subscription's weekly usage, its email) are
 * for whoever pays for it, not every reader of the session: the session's
 * owner, the organization's owners and admins, and instance admins. A
 * session from an older server without an owner shows them as before.
 *
 * @param me - The signed-in viewer.
 * @param session - The session's owner.
 * @returns True when the meters may be shown.
 */
export function mayViewPlanLimits(
  me: Pick<Me, 'id' | 'admin' | 'currentOrganization'>,
  session: Pick<SessionDetail, 'ownerId'>,
): boolean {
  if (session.ownerId === undefined || session.ownerId === me.id || me.admin === true) return true;
  const role = me.currentOrganization?.role;
  return role === 'owner' || role === 'admin';
}
