/** Hours and minutes in the browser's time zone, 24-hour clock ("21:14"). */
const CLOCK = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * Formats a timestamp as the time of day a chat message shows ("21:14").
 *
 * @param iso - ISO 8601 timestamp.
 * @returns Hours and minutes in local time, or an empty string when it is not a date.
 */
export function formatClock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : CLOCK.format(date);
}
