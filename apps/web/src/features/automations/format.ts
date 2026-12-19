import {
  parseCronExpression,
  SOURCE_CONTROL_PROVIDER_PROFILES,
  type AutomationEventKind,
  type AutomationEventTrigger,
  type AutomationRun,
  type AutomationRunReason,
  type AutomationRunStatus,
} from '@app/protocol';
import type { IconName } from '../../ui/Icon';
import type { StatusTone } from '../../ui/tone';

/** Display names and tones for the protocol's automation run statuses. */
export const runStatuses: Record<AutomationRunStatus, { label: string; tone: StatusTone }> = {
  starting: { label: 'Starting', tone: 'blue' },
  running: { label: 'Running', tone: 'blue' },
  succeeded: { label: 'Succeeded', tone: 'green' },
  failed: { label: 'Failed', tone: 'red' },
  skipped: { label: 'Skipped', tone: 'orange' },
  cancelled: { label: 'Cancelled', tone: 'orange' },
};

/** Display names for the protocol's automation run reasons. */
export const runReasons: Record<AutomationRunReason, string> = {
  previous_run_active: 'Previous run still active',
  minimum_interval: 'Minimum run interval has not elapsed',
  rate_limited: 'Hourly run limit reached',
  project_archived: 'Project archived',
  session_not_created: 'Session could not be created',
  session_failed: 'Session failed',
  turn_failed: 'Prompt turn failed',
  stopped: 'Run stopped',
};

/** Display names of the events an automation can start on. */
export const eventLabels: Record<AutomationEventKind, string> = {
  'ci.failed': 'CI failed',
  'ci.passed': 'CI passed',
  'pull_request.opened': 'Pull request opened',
  'pull_request.review_requested': 'Review requested',
  'pull_request.changes_requested': 'Changes requested',
  'pull_request.merged': 'Pull request merged',
  'session.finished': 'Session finished',
  'session.failed': 'Session failed',
  'automation.run_failed': 'Automation run failed',
  'issue.opened': 'Issue opened',
  'issue.labeled': 'Issue labelled',
};

/** The events, grouped as the editor lists them. */
export const eventGroups: readonly { title: string; kinds: readonly AutomationEventKind[] }[] = [
  {
    title: 'Pull and merge requests',
    kinds: [
      'pull_request.opened',
      'pull_request.review_requested',
      'pull_request.changes_requested',
      'pull_request.merged',
      'ci.failed',
      'ci.passed',
    ],
  },
  { title: 'Sessions', kinds: ['session.finished', 'session.failed'] },
  { title: 'Automations', kinds: ['automation.run_failed'] },
  { title: 'Issues', kinds: ['issue.opened', 'issue.labeled'] },
];

/**
 * Describes an event trigger: its events, then its filters.
 * @param trigger - The automation's event trigger.
 * @returns The events, comma-separated, and the filters that narrow them.
 */
export function describeEventTrigger(trigger: AutomationEventTrigger): {
  events: string;
  filters: string;
} {
  const filters = [
    trigger.branchPattern === null ? 'Any branch' : `Branches ${trigger.branchPattern}`,
    trigger.providers.length === 0
      ? 'any provider'
      : trigger.providers
          .map((provider) => SOURCE_CONTROL_PROVIDER_PROFILES[provider].label)
          .join(' or '),
    `at most ${String(trigger.maxRunsPerHour)} ${trigger.maxRunsPerHour === 1 ? 'run' : 'runs'} an hour`,
  ];
  return {
    events: `On ${trigger.events.map((kind) => eventLabels[kind]).join(', ')}`,
    filters: filters.join(' · '),
  };
}

/**
 * Says what started a run: the schedule, the user, or the event and what it was about.
 * @param run - The run.
 * @returns A short label, for example "CI failed · PR #12".
 */
export function describeRunTrigger(run: AutomationRun): string {
  if (run.trigger === 'manual') return 'Manual';
  if (run.event === null) return 'Scheduled';
  const { event } = run;
  const subject =
    event.failedRun !== null
      ? event.failedRun.name
      : event.pullRequest !== null
        ? `#${String(event.pullRequest.number)}`
        : (event.session?.title ?? event.branch);
  return subject === null ? eventLabels[event.kind] : `${eventLabels[event.kind]} · ${subject}`;
}

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const padded = (number: number) => String(number).padStart(2, '0');

/**
 * Describes the parsed schedule in words, using cron's either-day rule when
 * both day fields are restricted.
 * @param cron - The stored cron expression.
 * @returns A readable schedule or a fallback for older expressions.
 */
export function describeSchedule(cron: string): string {
  const parsed = parseCronExpression(cron);
  if (!parsed.ok) return 'Custom schedule';

  const { minutes, hours, daysOfMonth, daysOfWeek, months: scheduledMonths } = parsed.fields;
  const minute = minutes[0] ?? 0;
  let time: string;
  if (minutes.length === 1 && hours.length === 1) {
    time = `At ${padded(hours[0] ?? 0)}:${padded(minute)}`;
  } else if (
    minutes.length === 1 &&
    minute === 0 &&
    hours.every((hour, i) => hour === i * (24 / hours.length))
  ) {
    time = hours.length === 24 ? 'Every hour' : `Every ${String(24 / hours.length)} hours`;
  } else if (
    hours.length === 24 &&
    minute === 0 &&
    minutes.every((value, i) => value === i * (60 / minutes.length))
  ) {
    time = `Every ${String(60 / minutes.length)} minutes`;
  } else if (hours.length === 24) {
    time = `At minutes ${minutes.join(', ')} past the hour`;
  } else if (minutes.length === 60) {
    time = `Every minute during hours ${hours.map(padded).join(', ')}`;
  } else {
    time = `At minutes ${minutes.join(', ')} of hours ${hours.map(padded).join(', ')}`;
  }

  // Only a literal wildcard is ignored. A restricted field that covers
  // every day satisfies the scheduler's either-day rule on its own.
  const [, , monthDayField, , weekDayField] = cron.trim().split(/[ \t]+/);
  const everyDay =
    (monthDayField !== '*' && daysOfMonth.length === 31) ||
    (weekDayField !== '*' && daysOfWeek.length === 7);
  const monthDays =
    everyDay || monthDayField === '*' ? '' : `days ${daysOfMonth.join(', ')} of the month`;
  let weekDays =
    everyDay || weekDayField === '*' ? '' : daysOfWeek.map((day) => weekdays[day]).join(', ');
  if (weekDays === 'Mon, Tue, Wed, Thu, Fri') weekDays = 'weekdays';
  const days = [monthDays, weekDays].filter(Boolean).join(' or ');
  const month =
    scheduledMonths.length === 12
      ? ''
      : ` in ${scheduledMonths.map((value) => months[value - 1]).join(', ')}`;
  if (days === '' && month === '' && hours.length === 1 && minutes.length === 1) {
    return `${time} daily`;
  }
  return `${time}${days === '' ? '' : ` on ${days}`}${month}`;
}

/**
 * Formats a timestamp in the schedule's own time zone when available.
 * @param iso - The server's ISO timestamp.
 * @param timeZone - The schedule's time zone.
 * @returns The display time.
 */
export function scheduleTime(iso: string, timeZone: string): string {
  const date = new Date(iso);
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return iso;
  }
}

/**
 * Maps artifact media families to existing design system icons.
 * @param mediaType - The artifact's media type.
 * @returns The corresponding icon name.
 */
export function artifactIcon(mediaType: string): IconName {
  if (/^(image|video|audio)\//.test(mediaType)) return 'monitor';
  if (/\b(zip|gzip|tar|octet-stream)\b/.test(mediaType)) return 'artifacts';
  if (/\b(json|javascript|xml)\b/.test(mediaType)) return 'terminal';
  return 'file';
}
