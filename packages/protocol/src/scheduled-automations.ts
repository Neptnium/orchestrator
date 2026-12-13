import { z } from 'zod';
import {
  hasDefinedField,
  IdSchema,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_AUTOMATION_RUN_MESSAGE_LENGTH,
  MAX_PROMPT_LENGTH,
  TimestampSchema,
} from './common.js';
import { AutomationEventSchema, AutomationEventTriggerSchema } from './automation-events.js';
import type { SessionEvent } from './events.js';
import { SessionAgentChoiceSchema } from './project-settings.js';

/*
 * Automations (the sidebar's "Automations"): a prompt a project runs by
 * itself on a cron schedule, or when an event happens
 * (`automation-events.ts`). Each run creates a worker session of the
 * project and sends it the prompt, marked with the `automation` prompt
 * source. The server schedules them with pg-boss (one schedule per enabled
 * scheduled automation); this module only defines the cron subset it
 * accepts, the DTOs and how a run's outcome is read from its session. Not
 * to be confused with a session's automation toggles (`automation.ts`). See
 * docs/protocol.md, "Automations".
 */

/** Most automations one project holds. */
export const MAX_AUTOMATIONS_PER_PROJECT = 20;

/**
 * Minimum elapsed minutes between starts of one automation, which each reserve a sandbox.
 */
export const MIN_AUTOMATION_INTERVAL_MINUTES = 15;

/** Longest cron expression, in characters. */
export const MAX_CRON_EXPRESSION_LENGTH = 100;

/** Longest time zone name, in characters. */
export const MAX_TIME_ZONE_LENGTH = 64;

/** Most runs one page of an automation's history holds. */
export const MAX_AUTOMATION_RUN_PAGE_SIZE = 50;

/** Runs a page of history holds when the request names no size. */
export const AUTOMATION_RUN_PAGE_SIZE = 20;

/** Runs the server keeps per automation, newest first; older ones are deleted. */
export const AUTOMATION_RUN_HISTORY_LIMIT = 200;

/** Most upcoming times one schedule preview lists. */
export const MAX_SCHEDULE_PREVIEW_RUNS = 10;

/** The five fields of a cron expression, in order, with their ranges. */
export const CRON_FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
] as const;

/** The values a cron expression allows, field by field, from {@link parseCronExpression}. */
export interface CronFields {
  /** Minutes, 0 to 59, sorted. */
  minutes: number[];
  /** Hours, 0 to 23, sorted. */
  hours: number[];
  /** Days of the month, 1 to 31, sorted. */
  daysOfMonth: number[];
  /** Months, 1 to 12, sorted. */
  months: number[];
  /** Days of the week, 0 (Sunday) to 6, sorted; 7 reads as 0. */
  daysOfWeek: number[];
}

/** What {@link parseCronExpression} read: the fields, or why the expression is refused. */
export type CronParseResult =
  | {
      /** The expression is in the subset. */
      ok: true;
      /** Its fields. */
      fields: CronFields;
    }
  | {
      /** The expression is refused. */
      ok: false;
      /** Why, for the user. */
      error: string;
    };

/** Most days each month can have (29 for February: some years run it). */
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/**
 * Reads one field of a cron expression.
 *
 * @param text - The field.
 * @param field - Its name and range.
 * @returns The sorted values it allows, or why it is refused.
 */
function parseCronField(
  text: string,
  field: (typeof CRON_FIELDS)[number],
): number[] | { error: string } {
  const values = new Set<number>();
  const isWeekday = field.name === 'day of week';
  for (const item of text.split(',')) {
    const match = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(item);
    if (match === null) return { error: `Invalid ${field.name}: "${item}"` };
    const [, star, first, last, every] = match;
    if (star === undefined && last === undefined && every !== undefined) {
      return { error: `A step in the ${field.name} needs "*" or a range: "${item}"` };
    }
    const from = star === undefined ? Number(first) : field.min;
    // "*" in the day of week is 0 to 6: 7 is Sunday again.
    const to =
      star === undefined ? (last === undefined ? from : Number(last)) : isWeekday ? 6 : field.max;
    if (from < field.min || to > field.max) {
      return {
        error: `The ${field.name} goes from ${String(field.min)} to ${String(field.max)}: "${item}"`,
      };
    }
    if (from > to) return { error: `Empty range in the ${field.name}: "${item}"` };
    const step = every === undefined ? 1 : Number(every);
    if (step < 1 || step > field.max - field.min) {
      return { error: `Invalid step in the ${field.name}: "${item}"` };
    }
    const itemValues = new Set<number>();
    for (let value = from; value <= to; value += step) {
      itemValues.add(isWeekday && value === 7 ? 0 : value);
    }
    // The scheduler refuses a value two items give (`1-5,3`, or `0,7`: both Sunday).
    for (const value of itemValues) {
      if (values.has(value)) return { error: `A value repeats in the ${field.name}: "${text}"` };
      values.add(value);
    }
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Reads a cron expression of the subset automations accept.
 *
 * @remarks
 * Five fields separated by spaces: minute (0-59), hour (0-23), day of
 * month (1-31), month (1-12), day of week (0-7, 0 and 7 both Sunday).
 * A field is a comma-separated list of items, each `*`, `*` + `/step`, a
 * number, a range `a-b`, or a range with a step `a-b/step`; no value may
 * come from two items (`1-5,3` and `0,7` are refused, as the scheduler
 * does). Not accepted: seconds (a sixth field), names (`MON`, `JAN`), `?`,
 * `L`, `W`, `#`, a step after a single number (`5/15`) and macros
 * (`@daily`). Every expression of the subset is valid for the
 * server's scheduler (pg-boss, which reads cron with `cron-parser`), and
 * means what it means there: when both the day of month and the day of week
 * are restricted, a day matching either runs. An expression that can never
 * run (`0 0 31 2 *`) is refused.
 *
 * @param expression - The expression, for example `0 9 * * 1-5`.
 * @returns Its fields, or why it is refused.
 */
export function parseCronExpression(expression: string): CronParseResult {
  const text = expression.trim();
  if (text === '') return { ok: false, error: 'The schedule is empty' };
  if (text.length > MAX_CRON_EXPRESSION_LENGTH) {
    return { ok: false, error: 'The schedule is too long' };
  }
  const parts = text.split(/[ \t]+/);
  if (parts.length !== CRON_FIELDS.length) {
    return {
      ok: false,
      error: 'A schedule has five fields: minute, hour, day of month, month and day of week',
    };
  }
  const sets: number[][] = [];
  for (const [index, field] of CRON_FIELDS.entries()) {
    const values = parseCronField(parts[index] ?? '', field);
    if (!Array.isArray(values)) return { ok: false, error: values.error };
    sets.push(values);
  }
  const [minutes = [], hours = [], daysOfMonth = [], months = [], daysOfWeek = []] = sets;
  const fields = { minutes, hours, daysOfMonth, months, daysOfWeek };
  // cron-parser treats only the literal "*" in this subset as a wildcard.
  const weekdayWildcard = parts[4] === '*';
  const someDay = months.some((month) =>
    daysOfMonth.some((day) => day <= (DAYS_IN_MONTH[month - 1] ?? 31)),
  );
  if (weekdayWildcard && !someDay) return { ok: false, error: 'This schedule never runs' };
  return { ok: true, fields };
}

/**
 * Finds the shortest wall-clock gap between two fires a schedule allows, on the
 * minutes and hours of a day.
 *
 * @remarks
 * Conservative: it compares every run of a day with the next one, and the
 * last of a day with the first of the next day, as if every day ran.
 * The server checks elapsed time separately with {@link hasAutomationRunIntervalElapsed}.
 *
 * @param fields - Fields from {@link parseCronExpression}.
 * @returns The shortest gap, in minutes (1,440 for one run a day).
 */
export function cronMinIntervalMinutes(fields: Pick<CronFields, 'minutes' | 'hours'>): number {
  const times = fields.hours
    .flatMap((hour) => fields.minutes.map((minute) => hour * 60 + minute))
    .sort((a, b) => a - b);
  const first = times[0];
  const last = times.at(-1);
  if (first === undefined || last === undefined) return 24 * 60;
  let shortest = first + 24 * 60 - last;
  for (let index = 1; index < times.length; index++) {
    shortest = Math.min(shortest, (times[index] ?? 0) - (times[index - 1] ?? 0));
  }
  return shortest;
}

/**
 * Schema of the cron expression of an automation in requests: the subset
 * of {@link parseCronExpression}, running at most every
 * {@link MIN_AUTOMATION_INTERVAL_MINUTES} minutes.
 */
export const CronExpressionSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_CRON_EXPRESSION_LENGTH)
  .superRefine((value, ctx) => {
    const parsed = parseCronExpression(value);
    if (!parsed.ok) {
      ctx.addIssue({ code: 'custom', message: parsed.error });
    } else if (cronMinIntervalMinutes(parsed.fields) < MIN_AUTOMATION_INTERVAL_MINUTES) {
      ctx.addIssue({
        code: 'custom',
        message: `Runs must be at least ${String(MIN_AUTOMATION_INTERVAL_MINUTES)} minutes apart`,
      });
    }
  });

/**
 * Checks the elapsed interval before starting another run of an automation.
 *
 * @remarks
 * Use the last admitted run's start and the candidate start, even when the last
 * run finished. Read and reserve the start atomically with the overlap check.
 * A skipped run leaves the last admitted start untouched.
 *
 * @param previousStartedAt - ISO timestamp of the last admitted start, or null for the first run.
 * @param startedAt - ISO timestamp of the proposed start.
 * @returns Whether at least {@link MIN_AUTOMATION_INTERVAL_MINUTES} elapsed or this is the first run.
 */
export function hasAutomationRunIntervalElapsed(
  previousStartedAt: string | null,
  startedAt: string,
): boolean {
  return (
    previousStartedAt === null ||
    Date.parse(startedAt) - Date.parse(previousStartedAt) >=
      MIN_AUTOMATION_INTERVAL_MINUTES * 60_000
  );
}

/**
 * Tells whether a name is an IANA time zone this runtime knows.
 *
 * @remarks
 * Checked with `Intl` (`Europe/Paris`, `UTC`, `America/Argentina/Salta`).
 * The server checks it again with its scheduler before saving, which is
 * the final judge (`invalid_schedule`).
 *
 * @param timeZone - The name.
 * @returns True for a known zone.
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (!/^[A-Za-z0-9_+\-/]+$/.test(timeZone) || timeZone.length > MAX_TIME_ZONE_LENGTH) {
    return false;
  }
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone !== '';
  } catch {
    return false;
  }
}

/** Schema of an IANA time zone name in requests ({@link isValidTimeZone}). */
export const TimeZoneSchema = z.string().refine(isValidTimeZone, 'Unknown time zone');

/**
 * Schema of the schedule of an automation in requests: a cron expression
 * read in a time zone (the browser sends the user's).
 */
export const AutomationScheduleSchema = z.object({
  cron: CronExpressionSchema,
  timeZone: TimeZoneSchema,
});

/** The schedule of an automation. */
export type AutomationSchedule = z.infer<typeof AutomationScheduleSchema>;

/** Schema of an automation name in requests. */
export const AutomationNameSchema = z.string().trim().min(1).max(MAX_AUTOMATION_NAME_LENGTH);

/** Schema of the prompt of an automation in requests. */
export const AutomationPromptSchema = z.string().trim().min(1).max(MAX_PROMPT_LENGTH);

/**
 * What started a run: `schedule`, its schedule fired; `manual`, the user
 * asked for a run now (`POST /api/automations/:id/run`); `event`, an event
 * its event trigger lists (`AutomationRun.event` names it).
 */
export const AUTOMATION_RUN_TRIGGERS = ['schedule', 'manual', 'event'] as const;

/** Schema of a run trigger. */
export const AutomationRunTriggerSchema = z.enum(AUTOMATION_RUN_TRIGGERS);

/** What started a run, see {@link AUTOMATION_RUN_TRIGGERS}. */
export type AutomationRunTrigger = z.infer<typeof AutomationRunTriggerSchema>;

/**
 * Where a run stands.
 *
 * @remarks
 * `starting`: the server is creating its session. `running`: the session
 * exists and the prompt's turn has not ended. `succeeded`: the turn ended
 * normally (`end_turn`). `failed`: the session could not be created, or
 * it or its turn failed. `skipped`: the run did not start (see
 * `reason`). `cancelled`: the user stopped the turn or the session first.
 * The last four are final.
 */
export const AUTOMATION_RUN_STATUSES = [
  'starting',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
] as const;

/** Schema of a run status. */
export const AutomationRunStatusSchema = z.enum(AUTOMATION_RUN_STATUSES);

/** Where a run stands, see {@link AUTOMATION_RUN_STATUSES}. */
export type AutomationRunStatus = z.infer<typeof AutomationRunStatusSchema>;

/**
 * Why a run was skipped, failed or was cancelled.
 *
 * @remarks
 * - `previous_run_active` (skipped): the automation's previous run is still
 *   `starting` or `running`; runs of one automation never overlap;
 * - `minimum_interval` (skipped): the last admitted run started less than
 *   {@link MIN_AUTOMATION_INTERVAL_MINUTES} elapsed minutes ago;
 * - `rate_limited` (skipped): an event arrived while the automation had
 *   already started its `maxRunsPerHour` runs in the last 60 minutes;
 * - `project_archived` (skipped): the project is archived;
 * - `session_not_created` (failed): the session could not be created
 *   (sandbox limit, driver unavailable); `message` says why;
 * - `session_failed` (failed): the session crashed or failed before the
 *   turn ended;
 * - `turn_failed` (failed): the turn ended with `error`, `refusal` or
 *   `max_tokens`;
 * - `stopped` (cancelled): the turn was cancelled, the prompt dropped, or
 *   the session stopped before the turn ended.
 */
export const AUTOMATION_RUN_REASONS = [
  'previous_run_active',
  'minimum_interval',
  'rate_limited',
  'project_archived',
  'session_not_created',
  'session_failed',
  'turn_failed',
  'stopped',
] as const;

/** Schema of a run reason. */
export const AutomationRunReasonSchema = z.enum(AUTOMATION_RUN_REASONS);

/** Why a run ended as it did, see {@link AUTOMATION_RUN_REASONS}. */
export type AutomationRunReason = z.infer<typeof AutomationRunReasonSchema>;

/** The status each reason goes with. */
export const AUTOMATION_RUN_REASON_STATUS: Readonly<
  Record<AutomationRunReason, 'skipped' | 'failed' | 'cancelled'>
> = {
  previous_run_active: 'skipped',
  minimum_interval: 'skipped',
  rate_limited: 'skipped',
  project_archived: 'skipped',
  session_not_created: 'failed',
  session_failed: 'failed',
  turn_failed: 'failed',
  stopped: 'cancelled',
};

/**
 * Checks that a run's status, reason and end agree with each other.
 *
 * @remarks
 * The session is not checked: a run that had one keeps parsing once the
 * session is deleted and its `sessionId` becomes null.
 *
 * @param run - Status, reason and end of a run.
 * @returns False when a final status lacks its end or (but `succeeded`) its
 *   reason, a running one has either, or a reason goes with another status.
 */
export function consistentAutomationRun(run: {
  status: AutomationRunStatus;
  reason: AutomationRunReason | null;
  finishedAt: string | null;
}): boolean {
  const final = run.status !== 'starting' && run.status !== 'running';
  if (final !== (run.finishedAt !== null)) return false;
  if (run.status === 'starting' || run.status === 'running' || run.status === 'succeeded') {
    return run.reason === null;
  }
  return run.reason !== null && AUTOMATION_RUN_REASON_STATUS[run.reason] === run.status;
}

/**
 * Checks that a run's trigger and event agree: an `event` run names its
 * event, and only it does.
 *
 * @param run - Trigger and event of a run.
 * @returns True when they agree.
 */
export function consistentAutomationRunTrigger(run: {
  trigger: AutomationRunTrigger;
  event: unknown;
}): boolean {
  return (run.trigger === 'event') === (run.event !== null);
}

/** Schema of a run of an automation, as its history lists it. */
export const AutomationRunSchema = z
  .object({
    id: IdSchema,
    automationId: IdSchema,
    trigger: AutomationRunTriggerSchema,
    /**
     * The time the schedule named, when the user asked for a manual run, or
     * when the server observed the event.
     */
    scheduledFor: TimestampSchema,
    /** When the server took the run up. */
    startedAt: TimestampSchema,
    /** The worker session the run created, or null (skipped, not created, or deleted since). */
    sessionId: IdSchema.nullable(),
    status: AutomationRunStatusSchema,
    /** Why it was skipped, failed or was cancelled; null otherwise. */
    reason: AutomationRunReasonSchema.nullable(),
    /** Detail for the user (why the session was not created), or null. Never quotes a secret. */
    message: z.string().max(MAX_AUTOMATION_RUN_MESSAGE_LENGTH).nullable(),
    /** When it reached a final status; null while `starting` or `running`. */
    finishedAt: TimestampSchema.nullable(),
    /** The event that started an `event` run; null for the other triggers. */
    event: AutomationEventSchema.nullable().default(null),
  })
  .refine(consistentAutomationRun, 'Inconsistent run')
  .refine(consistentAutomationRunTrigger, 'Inconsistent run trigger');

/** A run of an automation. */
export type AutomationRun = z.infer<typeof AutomationRunSchema>;

/**
 * Tells whether an automation definition has exactly one trigger: a
 * schedule or an event trigger.
 *
 * @param definition - Its `schedule` and `event`, null or absent when unset.
 * @returns True when exactly one is set.
 */
export function hasOneAutomationTrigger(definition: {
  schedule?: unknown;
  event?: unknown;
}): boolean {
  const scheduled = (definition.schedule ?? null) !== null;
  const evented = (definition.event ?? null) !== null;
  return scheduled !== evented;
}

/**
 * Schema of an automation as the API returns it.
 *
 * @remarks
 * An automation has exactly one trigger: `schedule` (a cron expression),
 * or `event` (the events that start it, see `AutomationEventTriggerSchema`);
 * the other is null. `agent` holds the choices the automation made: absent
 * fields inherit the project's worker agent at each run
 * (`resolveSessionAgent`). `nextRunAt` is the next time its schedule fires,
 * from the server's scheduler; null while it is disabled, its project
 * archived, or it has no schedule.
 */
export const AutomationSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  name: z.string(),
  /** Its schedule; null for an event automation. */
  schedule: z.object({ cron: z.string(), timeZone: z.string() }).nullable(),
  /** Its event trigger; null for a scheduled automation. */
  event: AutomationEventTriggerSchema.nullable().default(null),
  /** The prompt each run sends. */
  prompt: z.string(),
  agent: SessionAgentChoiceSchema,
  enabled: z.boolean(),
  nextRunAt: TimestampSchema.nullable(),
  /** The newest run, or null before the first. */
  lastRun: AutomationRunSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** An automation as the API returns it. */
export type Automation = z.infer<typeof AutomationSchema>;

/** Schema of `GET /api/automations`: the user's automations, by name. */
export const AutomationListSchema = z.array(AutomationSchema);

/** The user's automations. */
export type AutomationList = z.infer<typeof AutomationListSchema>;

/**
 * Schema of the query of `GET /api/automations`: `projectId` lists one
 * project's automations; absent, every project's of the organization
 * `organizationId` names, or of the current organization
 * (`OrganizationFilterQuerySchema`).
 */
export const AutomationListQuerySchema = z.object({
  projectId: IdSchema.optional(),
  organizationId: IdSchema.optional(),
});

/** Query of `GET /api/automations`. */
export type AutomationListQuery = z.input<typeof AutomationListQuerySchema>;

/** Message of a request that names no trigger, or both. */
const ONE_TRIGGER = 'An automation has either a schedule or an event trigger';

/**
 * Schema of `POST /api/projects/:id/automations`, answered with the new
 * {@link AutomationSchema} (201).
 *
 * @remarks
 * Exactly one of `schedule` and `event` names the trigger. `agent`
 * (default `{}`: inherit everything) is checked once resolved against the
 * project's worker agent (`checkAgentSettings`, 422
 * `AgentSettingsApiError`). A project with
 * {@link MAX_AUTOMATIONS_PER_PROJECT} automations refuses another.
 */
export const CreateAutomationRequestSchema = z
  .object({
    name: AutomationNameSchema,
    schedule: AutomationScheduleSchema.optional(),
    event: AutomationEventTriggerSchema.optional(),
    prompt: AutomationPromptSchema,
    agent: SessionAgentChoiceSchema.default({}),
    enabled: z.boolean().default(true),
  })
  .refine(hasOneAutomationTrigger, { error: ONE_TRIGGER, path: ['schedule'] });

/** Body of `POST /api/projects/:id/automations`. */
export type CreateAutomationRequest = z.input<typeof CreateAutomationRequestSchema>;

/**
 * Schema of `PATCH /api/automations/:id`: the fields to change, at least
 * one, answered with the updated {@link AutomationSchema}. `schedule`,
 * `event` and `agent` are replaced whole; `schedule` makes it a scheduled
 * automation and `event` an event automation (not both at once).
 */
export const UpdateAutomationRequestSchema = z
  .object({
    name: AutomationNameSchema.optional(),
    schedule: AutomationScheduleSchema.optional(),
    event: AutomationEventTriggerSchema.optional(),
    prompt: AutomationPromptSchema.optional(),
    agent: SessionAgentChoiceSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine(hasDefinedField, 'Nothing to update')
  .refine((request) => request.schedule === undefined || request.event === undefined, {
    error: ONE_TRIGGER,
    path: ['schedule'],
  });

/** Body of `PATCH /api/automations/:id`. */
export type UpdateAutomationRequest = z.input<typeof UpdateAutomationRequestSchema>;

/**
 * Schema of the query of `GET /api/automations/:id/runs`: a page of the
 * history, newest first; `before` is the id of the last run of the
 * previous page.
 */
export const AutomationRunListQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_AUTOMATION_RUN_PAGE_SIZE)
    .default(AUTOMATION_RUN_PAGE_SIZE),
  before: IdSchema.optional(),
});

/** Query of `GET /api/automations/:id/runs`. */
export type AutomationRunListQuery = z.input<typeof AutomationRunListQuerySchema>;

/** Schema of `GET /api/automations/:id/runs`: a page of runs, newest first. */
export const AutomationRunPageSchema = z.object({
  runs: z.array(AutomationRunSchema).max(MAX_AUTOMATION_RUN_PAGE_SIZE),
  /** True when older runs exist after this page. */
  hasMore: z.boolean(),
});

/** A page of an automation's runs. */
export type AutomationRunPage = z.infer<typeof AutomationRunPageSchema>;

/**
 * Schema of `POST /api/automations/preview`: the next times a schedule
 * would fire, so the editor shows them before saving.
 */
export const SchedulePreviewRequestSchema = z.object({
  schedule: AutomationScheduleSchema,
  count: z.int().min(1).max(MAX_SCHEDULE_PREVIEW_RUNS).default(5),
});

/** Body of `POST /api/automations/preview`. */
export type SchedulePreviewRequest = z.input<typeof SchedulePreviewRequestSchema>;

/**
 * Schema of the answer of `POST /api/automations/preview`: the next times,
 * in order, computed by the server's scheduler (pg-boss
 * `previewSchedule`), so they match the runs.
 */
export const SchedulePreviewSchema = z.object({
  nextRuns: z.array(TimestampSchema).max(MAX_SCHEDULE_PREVIEW_RUNS),
});

/** The next times a schedule fires. */
export type SchedulePreview = z.infer<typeof SchedulePreviewSchema>;

/**
 * Error codes of the automation routes.
 *
 * @remarks
 * - `limit_reached` (409): the project has
 *   {@link MAX_AUTOMATIONS_PER_PROJECT} automations;
 * - `run_in_progress` (409): a manual run while a run is `starting` or
 *   `running`;
 * - `run_too_soon` (409): a manual run before the minimum elapsed interval;
 * - `project_archived` (409): a manual run, or enabling an automation, of
 *   an archived project;
 * - `invalid_schedule` (422): the scheduler refuses the time zone or the
 *   expression, though the schemas accepted them.
 */
export const AUTOMATION_ERROR_CODES = [
  'limit_reached',
  'run_in_progress',
  'run_too_soon',
  'project_archived',
  'invalid_schedule',
] as const;

/** Schema of an automation error code. */
export const AutomationErrorCodeSchema = z.enum(AUTOMATION_ERROR_CODES);

/** An automation error code, see {@link AUTOMATION_ERROR_CODES}. */
export type AutomationErrorCode = z.infer<typeof AutomationErrorCodeSchema>;

/** HTTP status of each automation error code. */
export const AUTOMATION_ERROR_HTTP_STATUS: Readonly<Record<AutomationErrorCode, number>> = {
  limit_reached: 409,
  run_in_progress: 409,
  run_too_soon: 409,
  project_archived: 409,
  invalid_schedule: 422,
};

/** How a run's session went so far, from {@link automationRunOutcome}. */
export type AutomationRunOutcome =
  | {
      /** The prompt's turn has not ended. */
      status: 'running';
    }
  | {
      /** The turn ended normally. */
      status: 'succeeded';
    }
  | {
      /** The turn or the session failed. */
      status: 'failed';
      /** Which. */
      reason: 'session_failed' | 'turn_failed';
    }
  | {
      /** The user stopped the turn or the session first. */
      status: 'cancelled';
      /** Always `stopped`. */
      reason: 'stopped';
    };

/**
 * Reads how an automation run went from its session's events.
 *
 * @remarks
 * The run follows the turn of its prompt (`promptCommandId`, the
 * `session.prompt` the server queued): `end_turn` succeeds; `cancelled`
 * cancels; `error`, `refusal` and `max_tokens` fail (`turn_failed`). A
 * `prompt.cancelled` for the prompt, or `session.detached` or
 * `session.stopped` before the turn ended, cancels; `session.crashed` or
 * `session.failed` fails (`session_failed`). Otherwise the run is still
 * running. A `turn.started` without `commandId` (an older runner) starts the
 * oldest queued prompt, as in `queuedPrompts`.
 *
 * @param events - The run session's events, in seq order.
 * @param promptCommandId - Command id of the run's prompt.
 * @returns The outcome so far.
 */
export function automationRunOutcome(
  events: readonly SessionEvent[],
  promptCommandId: string,
): AutomationRunOutcome {
  let queue: string[] = [];
  let turnId: string | null = null;
  for (const event of events) {
    switch (event.type) {
      case 'user.message':
        queue.push(event.payload.commandId);
        break;
      case 'turn.started': {
        const commandId = event.payload.commandId ?? queue[0];
        queue = queue.filter((queued) => queued !== commandId);
        if (commandId === promptCommandId) turnId = event.payload.turnId;
        break;
      }
      case 'prompt.cancelled':
        if (event.payload.commandId === promptCommandId) {
          return { status: 'cancelled', reason: 'stopped' };
        }
        queue = queue.filter((queued) => queued !== event.payload.commandId);
        break;
      case 'turn.completed':
        if (turnId !== null && event.payload.turnId === turnId) {
          switch (event.payload.stopReason) {
            case 'end_turn':
              return { status: 'succeeded' };
            case 'cancelled':
              return { status: 'cancelled', reason: 'stopped' };
            default:
              return { status: 'failed', reason: 'turn_failed' };
          }
        }
        break;
      case 'session.recovering':
        if (turnId !== null || queue.includes(promptCommandId)) {
          return { status: 'failed', reason: 'session_failed' };
        }
        queue = [];
        break;
      case 'session.detached':
      case 'session.stopped':
        return { status: 'cancelled', reason: 'stopped' };
      case 'session.crashed':
      case 'session.failed':
        return { status: 'failed', reason: 'session_failed' };
      default:
        break;
    }
  }
  return { status: 'running' };
}
