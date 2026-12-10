import type { TerminalItem } from './timeline';

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
];

/**
 * Formats a timestamp relative to now ("5 minutes ago").
 *
 * @param iso - ISO 8601 timestamp.
 * @param now - Current time in milliseconds, for tests.
 * @returns The relative time, "just now" under a minute, or "" for an invalid date.
 */
export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const seconds = Math.round((time - now) / 1000);
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return format.format(Math.trunc(seconds / size), unit);
  }
  return 'just now';
}

/**
 * Formats a timestamp as a local date and time, for tooltips.
 *
 * @param iso - ISO 8601 timestamp.
 * @returns The local date and time, or the input when it is not a date.
 */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * Formats a tool call input for display: strings as is, anything else as
 * indented JSON.
 *
 * @param input - Tool input from a `tool.call` event.
 * @returns Display text.
 */
export function formatToolInput(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input === undefined) return '';
  return JSON.stringify(input, null, 2);
}

/**
 * Counts the lines of a text, for collapsed output summaries.
 *
 * @param text - Any text.
 * @returns Number of lines; 0 for an empty text; a trailing newline does not count.
 */
export function countLines(text: string): number {
  if (text === '') return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

const TERMINAL_REASONS: Record<string, string> = {
  user: 'stopped by you',
  deleted: 'session deleted',
  shutdown: 'server shut down',
  container_exited: 'the sandbox container exited',
  oom_killed: 'the sandbox ran out of memory',
  container_missing: 'the sandbox container disappeared',
  provision_failed: 'the sandbox could not be created',
  runner_timeout: 'the runner did not connect in time',
  protocol_error: 'protocol error',
};

/**
 * Describes how a session ended, for the header and the timeline banner.
 *
 * @param item - Terminal timeline item.
 * @returns One sentence, e.g. "Crashed: the sandbox ran out of memory (exit code 137, OOM killed)."
 */
export function describeTerminal(item: TerminalItem): string {
  const label = { stopped: 'Stopped', crashed: 'Crashed', failed: 'Failed' }[item.status];
  const reason = TERMINAL_REASONS[item.reason] ?? item.reason;
  const facts: string[] = [];
  if (item.exitCode !== null) facts.push(`exit code ${item.exitCode}`);
  if (item.oomKilled) facts.push('OOM killed');
  const suffix = facts.length > 0 ? ` (${facts.join(', ')})` : '';
  return `${label}: ${reason}${suffix}.`;
}
