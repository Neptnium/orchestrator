import { formatAge } from '../../../../lib/format';

/*
 * Text helpers of the Info panel: relative times in the panel's "8m ago"
 * form, lists of names, counts, and the local dates of usage resets.
 */

/**
 * How long ago a timestamp was, as the Activity rows show it ("8m ago").
 *
 * @param iso - ISO 8601 timestamp.
 * @param now - Current time in milliseconds.
 * @returns "now" under a minute (and for future times), "8m ago", "2h ago",
 *   "3d ago"; "" for an invalid date.
 */
export function agoLabel(iso: string, now: number): string {
  const age = formatAge(iso, now);
  return age === '' || age === 'now' ? age : `${age} ago`;
}

/**
 * Joins names into an English list, shortened past a few ("build, e2e and 2 more").
 *
 * @param names - Names, in order.
 * @param max - Most names written out; 3 by default.
 * @returns The list, or "" for none.
 */
export function listNames(names: readonly string[], max = 3): string {
  const last = names.at(-1);
  if (last === undefined) return '';
  if (names.length === 1) return last;
  if (names.length > max) {
    return `${names.slice(0, max - 1).join(', ')} and ${String(names.length - max + 1)} more`;
  }
  return `${names.slice(0, -1).join(', ')} and ${last}`;
}

/**
 * A count with its noun ("1 commit", "50 files").
 *
 * @param count - How many.
 * @param noun - Singular noun.
 * @returns The count, with digit grouping, and the noun.
 */
export function counted(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
}

/** Hours and minutes of a time of day, 24-hour clock. */
const TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};

/**
 * Formats a coming time the way the usage meters say it: "today 19:00",
 * "Sat 19:00" within the week, else "18 Dec 19:00".
 *
 * @param at - The time, in epoch milliseconds.
 * @param now - Current time, in epoch milliseconds.
 * @param timeZone - Time zone to write it in; the browser's by default.
 * @returns The text.
 */
export function formatSoon(at: number, now: number, timeZone?: string): string {
  const time = new Intl.DateTimeFormat('en-GB', { ...TIME_OPTIONS, timeZone }).format(at);
  const day = (ms: number): string =>
    new Intl.DateTimeFormat('en-CA', { dateStyle: 'short', timeZone }).format(ms);
  if (day(at) === day(now)) return `today ${time}`;
  if (at - now < 6 * 24 * 3600 * 1000) {
    const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone }).format(at);
    return `${weekday} ${time}`;
  }
  const date = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(at);
  return `${date} ${time}`;
}

/**
 * Names the day of a coming time, for the pace sentence ("on Thursday").
 *
 * @param at - The time, in epoch milliseconds.
 * @param now - Current time, in epoch milliseconds.
 * @param timeZone - Time zone; the browser's by default.
 * @returns "today at 15:00", "tomorrow", or "on Thursday".
 */
export function formatDay(at: number, now: number, timeZone?: string): string {
  const day = (ms: number): string =>
    new Intl.DateTimeFormat('en-CA', { dateStyle: 'short', timeZone }).format(ms);
  if (day(at) === day(now)) {
    return `today at ${new Intl.DateTimeFormat('en-GB', { ...TIME_OPTIONS, timeZone }).format(at)}`;
  }
  if (day(at) === day(now + 24 * 3600 * 1000)) return 'tomorrow';
  return `on ${new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone }).format(at)}`;
}
