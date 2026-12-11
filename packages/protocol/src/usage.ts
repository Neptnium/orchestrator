import { z } from 'zod';
import { AgentDriverIdSchema, IdSchema, LocalIdSchema, TimestampSchema } from './common.js';

/*
 * Usage and quota: how much of the agent account's rate limits is used, as
 * the driver reports it (Claude Code's `quota/status` through the ACP
 * adapter, Codex's `account/rateLimits/read`). The runner writes a
 * `usage.updated` event with the whole snapshot; the side panel shows the
 * last one as usage meters with a pace marker.
 *
 * Every value may be unknown, and says so with `null`: the UI shows
 * "unknown", never a number the driver did not report.
 */

/**
 * How a driver judges a meter: `ok`, `warning` (close to the limit) or
 * `exceeded` (requests are refused until the reset).
 */
export const USAGE_METER_STATUSES = ['ok', 'warning', 'exceeded'] as const;

/** Schema of a meter status. */
export const UsageMeterStatusSchema = z.enum(USAGE_METER_STATUSES);

/** A meter status, see {@link USAGE_METER_STATUSES}. */
export type UsageMeterStatus = z.infer<typeof UsageMeterStatusSchema>;

/** Most meters one usage snapshot may carry. */
export const MAX_USAGE_METERS = 32;

/**
 * Schema of one usage meter: one rate-limit window of the account, or of one
 * model on it.
 *
 * @remarks
 * Every value except `meterId` may be null, meaning the driver did not
 * report it.
 */
export const UsageMeterSchema = z.object({
  /** Stable key chosen by the runner, unique in the snapshot (`seven_day`, `codex/primary`). */
  meterId: LocalIdSchema,
  /** The driver's own name for the meter ("Weekly limit"), for display when nothing better is known. */
  label: z.string().max(200).nullable(),
  /** Model the meter is limited to ("Fable"), or null for an account-wide meter. */
  model: z.string().max(200).nullable(),
  /** Length of the window in seconds (`604800` for a week), or null. */
  windowSeconds: z.int().min(1).nullable(),
  /** Percentage of the limit used; may exceed 100 when the provider says so. */
  usedPercent: z.number().min(0).nullable(),
  /** When the window resets, or null. */
  resetsAt: TimestampSchema.nullable(),
  /** The driver's judgement, or null. */
  status: UsageMeterStatusSchema.nullable(),
});

/** One usage meter. */
export type UsageMeter = z.infer<typeof UsageMeterSchema>;

/**
 * Fields of a usage snapshot, the payload of the `usage.updated` event.
 *
 * @remarks
 * A snapshot replaces the previous one whole: a meter that is no longer
 * listed is no longer known. An empty `meters` list means the driver
 * reported no meter.
 */
export const usageSnapshotShape = {
  driver: AgentDriverIdSchema,
  /**
   * The account as the driver names it (an email address when the driver
   * reports one), shown next to "Account"; null when not reported.
   */
  accountLabel: z.string().max(320).nullable(),
  /** The account's plan as the driver names it ("Claude Max", "plus"), or null. */
  planLabel: z.string().max(200).nullable(),
  /** The meters, in display order. */
  meters: z.array(UsageMeterSchema).max(MAX_USAGE_METERS),
};

/**
 * Schema of an entry of the planned `GET /api/usage`: the last usage
 * snapshot reported for a driver, by any session.
 */
export const UsageReportSchema = z.object({
  ...usageSnapshotShape,
  /** Session whose runner reported it. */
  sessionId: IdSchema,
  /** `ts` of its `usage.updated` event. */
  reportedAt: TimestampSchema,
});

/** The last usage snapshot of a driver. */
export type UsageReport = z.infer<typeof UsageReportSchema>;

/** Used percentage from which a meter is red, whatever the pace. */
export const USAGE_CRITICAL_PERCENT = 90;

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 24 * HOUR_SECONDS;

/**
 * Names a rate-limit window by its length, for meter titles ("Weekly",
 * "Weekly · Fable").
 *
 * @param windowSeconds - Length of the window, or null.
 * @returns `Weekly` (7 days), `Daily` (1 day), `N-day` (other whole days),
 *   `N-hour` (whole hours, `5-hour`), `N-minute` (whole minutes), else null.
 */
export function usageWindowLabel(windowSeconds: number | null): string | null {
  if (windowSeconds === null || !Number.isInteger(windowSeconds) || windowSeconds <= 0) {
    return null;
  }
  if (windowSeconds === 7 * DAY_SECONDS) return 'Weekly';
  if (windowSeconds === DAY_SECONDS) return 'Daily';
  if (windowSeconds % DAY_SECONDS === 0) return `${String(windowSeconds / DAY_SECONDS)}-day`;
  if (windowSeconds % HOUR_SECONDS === 0) return `${String(windowSeconds / HOUR_SECONDS)}-hour`;
  if (windowSeconds % 60 === 0) return `${String(windowSeconds / 60)}-minute`;
  return null;
}

/**
 * How a meter is coloured.
 *
 * @remarks
 * - `unknown`: no used percentage; show "unknown" and an empty track.
 * - `expired`: the window already reset, so the reading says nothing about
 *   the current one; show it like `unknown`.
 * - `critical` (red): at least {@link USAGE_CRITICAL_PERCENT} % used.
 * - `ahead_of_pace` (orange): more used than the elapsed share of the window.
 * - `under_pace` (blue): at most the elapsed share used.
 * - `unpaced` (blue, no "now" marker): used percentage known, but the
 *   window's length or reset time is not, so there is no pace to compare.
 */
export const USAGE_METER_TONES = [
  'unknown',
  'expired',
  'critical',
  'ahead_of_pace',
  'under_pace',
  'unpaced',
] as const;

/** How a meter is coloured, see {@link USAGE_METER_TONES}. */
export type UsageMeterTone = (typeof USAGE_METER_TONES)[number];

/** Fill colour of each tone (the design's blue, orange and red), or null for no fill. */
export const USAGE_METER_TONE_COLORS: Readonly<
  Record<UsageMeterTone, 'blue' | 'orange' | 'red' | null>
> = {
  unknown: null,
  expired: null,
  critical: 'red',
  ahead_of_pace: 'orange',
  under_pace: 'blue',
  unpaced: 'blue',
};

/** Everything a usage meter needs to be drawn, from {@link usageMeterView}. */
export interface UsageMeterView {
  /** Colour rule applied, see {@link USAGE_METER_TONES}. */
  tone: UsageMeterTone;
  /** Fill colour, or null (unknown, expired). */
  color: 'blue' | 'orange' | 'red' | null;
  /** Width of the fill in percent of the track, 0 to 100; null when nothing is drawn. */
  fillPercent: number | null;
  /**
   * Position of the "now" tick in percent of the track (the elapsed share of
   * the window, 0 to 100); null when the window is unknown or expired.
   */
  nowPercent: number | null;
  /**
   * Which day (or hour, for windows that are not whole days) of the window
   * "now" is in, for "Now: day 6 of 7"; null when `nowPercent` is null or the
   * window is not a whole number of hours.
   */
  period: { unit: 'day' | 'hour'; current: number; total: number } | null;
  /**
   * When usage reaches 100 % if it keeps its average pace since the window
   * started ("At this pace you hit the limit on Thursday"), in epoch
   * milliseconds; null when that is after the reset, already reached, or
   * unknown.
   */
  limitReachedAt: number | null;
}

/**
 * Computes how a usage meter is drawn at a given time.
 *
 * @remarks
 * The window started `windowSeconds` before `resetsAt`; its elapsed share is
 * `(now - start) / window`, clamped to 0..100 % (a clock skew can put "now"
 * before the start). Colour: red at {@link USAGE_CRITICAL_PERCENT} % or more,
 * else orange when the used percentage is above the elapsed share, else
 * blue. Pure: the caller passes the clock.
 *
 * @param meter - The meter's used percentage, window length and reset time.
 * @param now - Current time, in epoch milliseconds.
 * @returns How to draw the meter.
 */
export function usageMeterView(
  meter: Pick<UsageMeter, 'usedPercent' | 'windowSeconds' | 'resetsAt'>,
  now: number,
): UsageMeterView {
  const view = (
    tone: UsageMeterTone,
    rest: Partial<Omit<UsageMeterView, 'tone' | 'color'>> = {},
  ): UsageMeterView => ({
    tone,
    color: USAGE_METER_TONE_COLORS[tone],
    fillPercent: null,
    nowPercent: null,
    period: null,
    limitReachedAt: null,
    ...rest,
  });
  const resetsAt = meter.resetsAt === null ? Number.NaN : Date.parse(meter.resetsAt);
  if (Number.isFinite(resetsAt) && now >= resetsAt) return view('expired');
  const used = meter.usedPercent;
  if (used === null || !Number.isFinite(used) || used < 0) return view('unknown');
  const fillPercent = Math.min(used, 100);
  const windowMs = meter.windowSeconds === null ? Number.NaN : meter.windowSeconds * 1000;
  const paced = Number.isFinite(resetsAt) && Number.isFinite(windowMs) && windowMs > 0;
  if (!paced) return view(used >= USAGE_CRITICAL_PERCENT ? 'critical' : 'unpaced', { fillPercent });
  const start = resetsAt - windowMs;
  const elapsedMs = Math.min(Math.max(now - start, 0), windowMs);
  const nowPercent = (elapsedMs / windowMs) * 100;
  const tone: UsageMeterTone =
    used >= USAGE_CRITICAL_PERCENT
      ? 'critical'
      : used > nowPercent
        ? 'ahead_of_pace'
        : 'under_pace';
  const seconds = windowMs / 1000;
  const unitSeconds =
    seconds % DAY_SECONDS === 0 ? DAY_SECONDS : seconds % HOUR_SECONDS === 0 ? HOUR_SECONDS : null;
  const period =
    unitSeconds === null
      ? null
      : {
          unit: unitSeconds === DAY_SECONDS ? ('day' as const) : ('hour' as const),
          current: Math.min(
            Math.floor(elapsedMs / (unitSeconds * 1000)) + 1,
            seconds / unitSeconds,
          ),
          total: seconds / unitSeconds,
        };
  let limitReachedAt: number | null = null;
  if (used > 0 && used < 100 && elapsedMs > 0) {
    const at = start + (elapsedMs * 100) / used;
    if (at < resetsAt) limitReachedAt = Math.round(at);
  }
  return view(tone, { fillPercent, nowPercent, period, limitReachedAt });
}
