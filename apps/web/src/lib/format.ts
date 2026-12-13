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
 * Formats how long ago a timestamp was, in the compact form of the sidebar
 * rows ("now", "5m", "2h", "3d", "6w").
 *
 * @param iso - ISO 8601 timestamp.
 * @param now - Current time in milliseconds, for tests.
 * @returns The age, "now" under a minute (and for future times), or "" for an invalid date.
 */
export function formatAge(iso: string, now: number = Date.now()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

/**
 * Formats a duration the way the chat shows it ("52s", "4m 12s", "7m", "1h 5m").
 *
 * @param ms - Duration in milliseconds; negative values count as 0.
 * @returns The duration: seconds under a minute, minutes and seconds under
 *   ten minutes, whole minutes under an hour, then hours and minutes.
 */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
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
 * Formats a tool call input for display: strings as is, a `{ command }`
 * object as its command, anything else as indented JSON.
 *
 * @param input - Tool input from a `tool.call` event.
 * @returns Display text.
 */
export function formatToolInput(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input === undefined) return '';
  // A shell tool's input is usually `{ command }`: show the command itself.
  if (typeof input === 'object' && input !== null && Object.keys(input).length === 1) {
    const { command } = input as { command?: unknown };
    if (typeof command === 'string') return command;
  }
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
  agent_account_revoked: 'access to the agent account was revoked',
  container_exited: 'the sandbox container exited',
  oom_killed: 'the sandbox ran out of memory',
  container_missing: 'the sandbox container disappeared',
  volume_missing: 'the sandbox volume disappeared',
  provision_failed: 'the sandbox could not be created',
  runner_timeout: 'the runner did not connect in time',
  protocol_error: 'protocol error',
  driver_failed: 'the agent hit an error it could not recover from',
  workspace_unavailable: 'the sandbox workspace could not be verified',
};

/** How a session ended: the facts of its terminal event that {@link describeTerminal} reads. */
export interface TerminalFacts {
  /** Terminal status. */
  status: 'stopped' | 'crashed' | 'failed';
  /** The event's reason code. */
  reason: string;
  /** Exit code of the sandbox, when known. */
  exitCode: number | null;
  /** Whether the sandbox was killed for running out of memory. */
  oomKilled: boolean;
}

/**
 * Describes how a session ended, for the header and the timeline banner.
 *
 * @param item - The terminal event's facts (a terminal timeline item).
 * @returns One sentence, e.g. "Crashed: the sandbox ran out of memory (exit code 137, OOM killed)."
 */
export function describeTerminal(item: TerminalFacts): string {
  const label = { stopped: 'Stopped', crashed: 'Crashed', failed: 'Failed' }[item.status];
  const reason = TERMINAL_REASONS[item.reason] ?? item.reason;
  const facts: string[] = [];
  if (item.exitCode !== null) facts.push(`exit code ${item.exitCode}`);
  if (item.oomKilled) facts.push('OOM killed');
  const suffix = facts.length > 0 ? ` (${facts.join(', ')})` : '';
  return `${label}: ${reason}${suffix}.`;
}
