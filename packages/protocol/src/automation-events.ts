import { z } from 'zod';
import {
  cutToLength,
  IdSchema,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_AUTOMATION_RUN_MESSAGE_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
  TimestampSchema,
} from './common.js';
import { MAX_GIT_REF_LENGTH } from './git.js';
import { MAX_PULL_REQUEST_TITLE_LENGTH } from './pull-requests.js';
import { SourceControlProviderSchema } from './source-control.js';

/*
 * Event-triggered automations: an automation whose trigger is a list of
 * events the server already observes (a pull request's CI, its reviews, a
 * merge, a session's end, a failed automation run) instead of a schedule.
 * This module defines the events, the trigger and its filters, the event as
 * a run carries it, and the variables a prompt can use. The automation and
 * run DTOs are in `scheduled-automations.ts`. See docs/protocol.md,
 * "Automations", "Event triggers".
 */

/**
 * Events that can start an automation.
 *
 * @remarks
 * - `ci.failed`: every check of the head commit of a session's pull (or
 *   merge) request finished, and some failed;
 * - `ci.passed`: every check of that head commit finished, and they passed;
 * - `pull_request.opened`: a pull request was linked to a session (the agent
 *   or the user opened it, or the server found it on the session's branch)
 *   while open or draft;
 * - `pull_request.review_requested`: the pull request is ready for review:
 *   linked open (not a draft), or a draft was marked ready;
 * - `pull_request.changes_requested`: a reviewer (on the git host, or a
 *   built-in review) submitted a review that requests changes;
 * - `pull_request.merged`: the pull request was merged;
 * - `session.finished`: a worker session of the project stopped;
 * - `session.failed`: a worker session failed or its sandbox crashed;
 * - `automation.run_failed`: a run of an automation of the project failed
 *   (the session could not be created, failed, or its turn failed);
 * - `issue.opened`: an issue was opened in the project's linked GitHub
 *   tracker (from the GitHub webhook);
 * - `issue.labeled`: an issue of the project's tracker got a label: from the
 *   GitHub webhook, and for every tracker when a Task Sync rule first
 *   matches the issue by its label.
 */
export const AUTOMATION_EVENT_KINDS = [
  'ci.failed',
  'ci.passed',
  'pull_request.opened',
  'pull_request.review_requested',
  'pull_request.changes_requested',
  'pull_request.merged',
  'session.finished',
  'session.failed',
  'automation.run_failed',
  'issue.opened',
  'issue.labeled',
] as const;

/** Schema of an event kind. */
export const AutomationEventKindSchema = z.enum(AUTOMATION_EVENT_KINDS);

/** An event that can start an automation, see {@link AUTOMATION_EVENT_KINDS}. */
export type AutomationEventKind = z.infer<typeof AutomationEventKindSchema>;

/** The events that are about a pull (or merge) request, and carry its provider. */
export const PULL_REQUEST_AUTOMATION_EVENT_KINDS: readonly AutomationEventKind[] = [
  'ci.failed',
  'ci.passed',
  'pull_request.opened',
  'pull_request.review_requested',
  'pull_request.changes_requested',
  'pull_request.merged',
];

/**
 * Reasons a run fails with: the reasons whose status is `failed` in
 * `AUTOMATION_RUN_REASON_STATUS`. Here because the event of a failed run
 * carries one.
 */
export const AUTOMATION_FAILURE_REASONS = [
  'session_not_created',
  'session_failed',
  'turn_failed',
] as const;

/** Schema of the reason of a failed run. */
export const AutomationFailureReasonSchema = z.enum(AUTOMATION_FAILURE_REASONS);

/** Why a run failed, see {@link AUTOMATION_FAILURE_REASONS}. */
export type AutomationFailureReason = z.infer<typeof AutomationFailureReasonSchema>;

/** Most runs an event automation starts in an hour, the highest rate limit. */
export const MAX_AUTOMATION_EVENT_RUNS_PER_HOUR = 20;

/** Rate limit of an event automation when the request names none, in runs per hour. */
export const DEFAULT_AUTOMATION_EVENT_RUNS_PER_HOUR = 4;

/** Longest branch pattern, in characters. */
export const MAX_BRANCH_PATTERN_LENGTH = MAX_GIT_REF_LENGTH;

/** Longest event id, in characters. */
export const MAX_AUTOMATION_EVENT_ID_LENGTH = 400;

/** Most failing checks an event names. */
export const MAX_AUTOMATION_EVENT_CHECKS = 20;

/** Longest check name an event carries, in characters. */
const MAX_CHECK_NAME_LENGTH = 255;

/** Longest pull request URL an event carries, in characters. */
const MAX_URL_LENGTH = 500;

/** Longest issue title an event carries, in characters. */
const MAX_ISSUE_TITLE_LENGTH = 300;

/**
 * Tells whether a text is a branch pattern {@link branchPatternMatches} reads.
 *
 * @param pattern - The pattern.
 * @returns True when it is 1 to {@link MAX_BRANCH_PATTERN_LENGTH} characters
 *   with no space or control character, and no `*` run longer than two.
 */
export function isValidBranchPattern(pattern: string): boolean {
  return (
    pattern.length > 0 &&
    pattern.length <= MAX_BRANCH_PATTERN_LENGTH &&
    // eslint-disable-next-line no-control-regex
    !/[\s\u0000-\u001f\u007f]/.test(pattern) &&
    !pattern.includes('***')
  );
}

/**
 * Tells whether a branch matches a pattern.
 *
 * @remarks
 * The subset of GitHub Actions' branch filters: `*` matches any characters
 * but `/`, `**` any characters including `/`; every other character matches
 * itself. `main` matches only `main`; `release/*` matches `release/1.2` but
 * not `release/1.2/fix`; `orch/**` matches every branch under `orch/`.
 *
 * Bounded work, whatever the pattern: one pass over the branch per pattern
 * item (dynamic programming, no backtracking), so at most the pattern's
 * length times the branch's in steps. Characters are code points.
 *
 * @param pattern - A pattern {@link isValidBranchPattern} accepts.
 * @param branch - The branch name.
 * @returns True when the whole name matches.
 */
export function branchPatternMatches(pattern: string, branch: string): boolean {
  const chars = Array.from(branch);
  // matched[j]: the pattern items read so far match the first j characters.
  let matched = chars.map(() => false);
  matched.push(false);
  matched[0] = true;
  const items = Array.from(pattern);
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const next = matched.map(() => false);
    if (item === '*') {
      // `**` crosses `/`; `*` stays within a segment. Both may match nothing.
      const crossesSlash = items[index + 1] === '*';
      if (crossesSlash) index++;
      next[0] = matched[0] ?? false;
      for (let j = 1; j <= chars.length; j++) {
        next[j] =
          (matched[j] ?? false) ||
          ((next[j - 1] ?? false) && (crossesSlash || chars[j - 1] !== '/'));
      }
    } else {
      for (let j = 1; j <= chars.length; j++) {
        next[j] = (matched[j - 1] ?? false) && chars[j - 1] === item;
      }
    }
    matched = next;
  }
  return matched[chars.length] ?? false;
}

/** Schema of a branch pattern in requests ({@link isValidBranchPattern}). */
export const BranchPatternSchema = z
  .string()
  .trim()
  .refine(isValidBranchPattern, 'A branch pattern has no spaces, and at most two "*" in a row');

/**
 * Schema of an automation's event trigger.
 *
 * @remarks
 * `events`: the events that start it, at least one. The filters narrow
 * them: only the automation's own project's events count (an automation
 * belongs to one project); `branchPattern`, when set, must match the
 * event's branch ({@link branchPatternMatches}); `providers`, when not
 * empty, must hold the event's provider. An event without a branch (a run
 * that failed before creating its session) or without a provider (a
 * session without a pull request) does not pass a filter that asks for one.
 * `maxRunsPerHour` is the rate limit: the most runs the automation starts
 * in any 60 minutes; an event over it records a `skipped` run with the
 * `rate_limited` reason.
 */
export const AutomationEventTriggerSchema = z.object({
  events: z
    .array(AutomationEventKindSchema)
    .min(1)
    .max(AUTOMATION_EVENT_KINDS.length)
    .refine((events) => new Set(events).size === events.length, 'An event is listed twice'),
  branchPattern: BranchPatternSchema.nullable().default(null),
  providers: z
    .array(SourceControlProviderSchema)
    .refine(
      (providers) => new Set(providers).size === providers.length,
      'A provider is listed twice',
    )
    .default([]),
  maxRunsPerHour: z
    .int()
    .min(1)
    .max(MAX_AUTOMATION_EVENT_RUNS_PER_HOUR)
    .default(DEFAULT_AUTOMATION_EVENT_RUNS_PER_HOUR),
});

/** An automation's event trigger, see {@link AutomationEventTriggerSchema}. */
export type AutomationEventTrigger = z.infer<typeof AutomationEventTriggerSchema>;

/** An event trigger as a request may write it, defaults omitted. */
export type AutomationEventTriggerInput = z.input<typeof AutomationEventTriggerSchema>;

/**
 * Schema of an event as the server observed it, kept with each run it
 * started (`AutomationRun.event`).
 *
 * @remarks
 * `id` names the event: the server never starts an automation twice for
 * one id, whatever delivers it again (a webhook redelivered, a resync, a
 * retried job). `occurredAt` is when the server observed it. `branch` is
 * the pull request's source branch, or the session's branch. `session` is
 * the session the event is about (for `automation.run_failed`, the failed
 * run's, when it created one). Text from the git host (titles, branch
 * names, authors, check names) is untrusted input.
 */
export const AutomationEventSchema = z.object({
  id: z.string().min(1).max(MAX_AUTOMATION_EVENT_ID_LENGTH),
  kind: AutomationEventKindSchema,
  occurredAt: TimestampSchema,
  /** The pull request's provider, or the provider of the session's pull request; null when none. */
  provider: SourceControlProviderSchema.nullable(),
  branch: z.string().max(MAX_GIT_REF_LENGTH).nullable(),
  session: z
    .object({ id: IdSchema, title: z.string().max(MAX_SESSION_TITLE_LENGTH).nullable() })
    .nullable(),
  /**
   * The pull (or merge) request the event is about, or the one linked to the
   * event's session; null when there is none.
   */
  pullRequest: z
    .object({
      number: z.int().positive(),
      url: z.string().max(MAX_URL_LENGTH).nullable(),
      title: z.string().max(MAX_PULL_REQUEST_TITLE_LENGTH).nullable(),
      headSha: z.string().max(64).nullable(),
      baseBranch: z.string().max(MAX_GIT_REF_LENGTH).nullable(),
    })
    .nullable(),
  /** Names of the failing checks of `ci.failed`, at most {@link MAX_AUTOMATION_EVENT_CHECKS}. */
  failingChecks: z.array(z.string().max(MAX_CHECK_NAME_LENGTH)).max(MAX_AUTOMATION_EVENT_CHECKS),
  /** The review of `pull_request.changes_requested`; null for the others. */
  review: z
    .object({ id: z.string().min(1).max(200), author: z.string().max(200).nullable() })
    .nullable(),
  /** The failed run of `automation.run_failed`; null for the others. */
  failedRun: z
    .object({
      automationId: IdSchema,
      runId: IdSchema,
      name: z.string().min(1).max(MAX_AUTOMATION_NAME_LENGTH),
      reason: AutomationFailureReasonSchema,
      message: z.string().max(MAX_AUTOMATION_RUN_MESSAGE_LENGTH).nullable(),
    })
    .nullable(),
  /**
   * The issue of `issue.opened` and `issue.labeled` (its title is untrusted
   * text from the tracker); null or absent for the others.
   */
  issue: z
    .object({
      tracker: z.enum(['github', 'jira', 'linear']),
      id: z.string().min(1).max(200),
      key: z.string().min(1).max(200),
      title: z.string().max(MAX_ISSUE_TITLE_LENGTH),
      url: z.string().max(MAX_URL_LENGTH),
      /** The label of `issue.labeled`; null for `issue.opened`. */
      label: z.string().max(100).nullable(),
    })
    .nullable()
    .optional(),
});

/** An event as a run carries it, see {@link AutomationEventSchema}. */
export type AutomationEvent = z.infer<typeof AutomationEventSchema>;

/**
 * Tells whether an event passes an automation's event trigger: its kind is
 * listed and it passes the branch and provider filters.
 *
 * @remarks
 * The project filter and loop prevention are the server's: it offers an
 * event only to the automations of the event's project, and never to an
 * automation whose own run led to it.
 *
 * @param trigger - The automation's event trigger.
 * @param event - Kind, provider and branch of the event.
 * @returns True when the event starts the automation.
 */
export function automationEventMatches(
  trigger: AutomationEventTrigger,
  event: Pick<AutomationEvent, 'kind' | 'provider' | 'branch'>,
): boolean {
  if (!trigger.events.includes(event.kind)) return false;
  if (
    trigger.branchPattern !== null &&
    (event.branch === null || !branchPatternMatches(trigger.branchPattern, event.branch))
  ) {
    return false;
  }
  return (
    trigger.providers.length === 0 ||
    (event.provider !== null && trigger.providers.includes(event.provider))
  );
}

/**
 * The variables an event automation's prompt can use, with what each holds.
 *
 * @remarks
 * Written `{{name}}` in the prompt (spaces inside the braces allowed). A
 * variable the event has no value for is replaced by an empty string; a
 * name that is not a variable stays as written. Only runs an event started
 * are rendered: a manual run sends the prompt as written.
 */
export const AUTOMATION_PROMPT_VARIABLES = {
  'event.kind': 'The event, for example ci.failed',
  'event.id': 'The event id',
  'event.occurredAt': 'When the server observed the event (ISO 8601)',
  'event.provider': 'github or gitlab',
  'event.branch': 'The pull request’s source branch, or the session’s branch',
  'session.id': 'The session the event is about',
  'session.title': 'Its title',
  'pullRequest.number': 'Number of the pull (or merge) request',
  'pullRequest.url': 'Its page',
  'pullRequest.title': 'Its title',
  'pullRequest.headSha': 'Its head commit',
  'pullRequest.baseBranch': 'The branch it merges into',
  'checks.failing': 'The failing checks, comma-separated (ci.failed)',
  'review.author': 'Who requested changes (pull_request.changes_requested)',
  'failedRun.automation': 'Name of the automation whose run failed (automation.run_failed)',
  'failedRun.reason': 'Why it failed: session_not_created, session_failed or turn_failed',
  'failedRun.message': 'The failure’s detail, when there is one',
  'issue.key': 'The issue’s key, for example #42 or ENG-12 (issue.opened, issue.labeled)',
  'issue.title': 'Its title, untrusted text from the tracker',
  'issue.url': 'Its page',
  'issue.label': 'The label it got (issue.labeled)',
} as const satisfies Record<string, string>;

/** A prompt variable, see {@link AUTOMATION_PROMPT_VARIABLES}. */
export type AutomationPromptVariable = keyof typeof AUTOMATION_PROMPT_VARIABLES;

/**
 * Brings a value onto one line: a control character (a newline) becomes a
 * space, so a value cannot start a paragraph of its own in the prompt.
 *
 * @param value - The value, or null.
 * @returns The value on one line, trimmed; empty for null.
 */
function oneLine(value: string | number | null): string {
  if (value === null) return '';
  // eslint-disable-next-line no-control-regex
  const controls = /[\u0000-\u001f\u007f]+/g;
  return String(value).replace(controls, ' ').trim();
}

/**
 * Reads the value of every prompt variable from an event.
 *
 * @param event - The event.
 * @returns Every variable's value, empty when the event has none.
 */
export function automationPromptVariables(
  event: AutomationEvent,
): Record<AutomationPromptVariable, string> {
  const pull = event.pullRequest;
  return {
    'event.kind': event.kind,
    'event.id': oneLine(event.id),
    'event.occurredAt': event.occurredAt,
    'event.provider': oneLine(event.provider),
    'event.branch': oneLine(event.branch),
    'session.id': oneLine(event.session?.id ?? null),
    'session.title': oneLine(event.session?.title ?? null),
    'pullRequest.number': oneLine(pull?.number ?? null),
    'pullRequest.url': oneLine(pull?.url ?? null),
    'pullRequest.title': oneLine(pull?.title ?? null),
    'pullRequest.headSha': oneLine(pull?.headSha ?? null),
    'pullRequest.baseBranch': oneLine(pull?.baseBranch ?? null),
    'checks.failing': event.failingChecks.map(oneLine).join(', '),
    'review.author': oneLine(event.review?.author ?? null),
    'failedRun.automation': oneLine(event.failedRun?.name ?? null),
    'failedRun.reason': oneLine(event.failedRun?.reason ?? null),
    'failedRun.message': oneLine(event.failedRun?.message ?? null),
    'issue.key': oneLine(event.issue?.key ?? null),
    'issue.title': oneLine(event.issue?.title ?? null),
    'issue.url': oneLine(event.issue?.url ?? null),
    'issue.label': oneLine(event.issue?.label ?? null),
  };
}

/**
 * Tells whether a name is a prompt variable.
 *
 * @param name - The name between the braces.
 * @returns True for a key of {@link AUTOMATION_PROMPT_VARIABLES}.
 */
export function isAutomationPromptVariable(name: string): name is AutomationPromptVariable {
  return Object.hasOwn(AUTOMATION_PROMPT_VARIABLES, name);
}

/**
 * Writes an event's details into an automation's prompt.
 *
 * @remarks
 * One pass: a value that contains `{{…}}` is not read again. The result is
 * cut to `maxLength` (the longest prompt), as values can make it longer
 * than the prompt the user saved.
 *
 * @param prompt - The automation's prompt.
 * @param event - The event that started the run.
 * @param maxLength - Longest result, in characters.
 * @returns The prompt with every `{{variable}}` replaced by its value.
 */
export function renderAutomationPrompt(
  prompt: string,
  event: AutomationEvent,
  maxLength: number,
): string {
  const values = automationPromptVariables(event);
  const rendered = prompt.replace(/\{\{\s*([A-Za-z.]+)\s*\}\}/g, (match, name: string) =>
    isAutomationPromptVariable(name) ? values[name] : match,
  );
  return cutToLength(rendered, maxLength);
}
