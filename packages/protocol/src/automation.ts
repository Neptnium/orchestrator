import { z } from 'zod';
import {
  hasDefinedField,
  IdSchema,
  MAX_AUTOMATION_NAME_LENGTH,
  MAX_SESSION_TITLE_LENGTH,
} from './common.js';
import type { SessionEvent } from './events.js';
import { GitRefTextSchema, GitShaSchema } from './git.js';
import { SESSION_ROLE_LABELS } from './session-meta.js';

/*
 * Session automation: what the server does by itself around a worker's pull
 * request (the Info panel's "Session controls" and the Review panel's "Auto
 * review"), and how a prompt the server sent by itself is marked so the
 * timeline does not show it as typed by the user.
 */

/**
 * Most automatic fix prompts the server sends in a row for one problem of a
 * pull request ("up to 3 tries").
 *
 * @remarks
 * Counted per pull request and per kind: `ci_failure` prompts since the
 * checks last passed, `merge_conflict` prompts since it last merged cleanly.
 * After the last try the server stops and the card stays on "Checks failed"
 * or "Not mergeable".
 */
export const MAX_AUTO_FIX_ATTEMPTS = 3;

/**
 * Schema of a session's automation toggles.
 *
 * @remarks
 * They live on the session (`SessionSummary.automation`) and are changed
 * with `PATCH /api/sessions/:id`. Only the server acts on them, and only for
 * a worker session with a pull request:
 * - `fixCiFailures`: when the checks of the open pull request fail on its
 *   head, or it conflicts with its base, the server sends the worker a
 *   prompt whose source is `ci_failure` or `merge_conflict`, at most
 *   {@link MAX_AUTO_FIX_ATTEMPTS} times in a row;
 * - `fixReviewComments`: when a review asks for changes (a built-in review
 *   run, or a review on the git host), the server sends its comments with
 *   the source `review_comments`;
 * - `archiveOnMerge`: when the pull request is merged, the server archives
 *   the session, as `PATCH { archived: true }` does;
 * - `autoReview`: the server starts a built-in review when the pull request
 *   is opened or marked ready, and again for each new head commit.
 *
 * Every field has a default, so the answer of a server without automation
 * still parses: all off ({@link SESSION_AUTOMATION_OFF}).
 */
export const SessionAutomationSchema = z.object({
  /** "Automatically fix CI failures". */
  fixCiFailures: z.boolean().default(false),
  /** "Automatically fix review comments". */
  fixReviewComments: z.boolean().default(false),
  /** "Archive on merge". */
  archiveOnMerge: z.boolean().default(false),
  /** "Auto review". */
  autoReview: z.boolean().default(false),
});

/** A session's automation toggles, see {@link SessionAutomationSchema}. */
export type SessionAutomation = z.infer<typeof SessionAutomationSchema>;

/** Every toggle off: a session of a server that does not automate anything. */
export const SESSION_AUTOMATION_OFF: Readonly<SessionAutomation> = {
  fixCiFailures: false,
  fixReviewComments: false,
  archiveOnMerge: false,
  autoReview: false,
};

/**
 * Toggles a new worker session starts with, once the server implements
 * them: it fixes failing checks and review comments by itself, and leaves
 * archiving and reviews to the user.
 */
export const DEFAULT_WORKER_AUTOMATION: Readonly<SessionAutomation> = {
  fixCiFailures: true,
  fixReviewComments: true,
  archiveOnMerge: false,
  autoReview: false,
};

/**
 * Schema of the `automation` field of `PATCH /api/sessions/:id`: the toggles
 * to change, at least one. Absent toggles keep their value.
 */
export const SessionAutomationPatchSchema = z
  .object({
    fixCiFailures: z.boolean().optional(),
    fixReviewComments: z.boolean().optional(),
    archiveOnMerge: z.boolean().optional(),
    autoReview: z.boolean().optional(),
  })
  .refine(hasDefinedField, 'Nothing to change');

/** Toggles to change, see {@link SessionAutomationPatchSchema}. */
export type SessionAutomationPatch = z.infer<typeof SessionAutomationPatchSchema>;

/**
 * Applies a patch to a session's toggles.
 *
 * @param current - Toggles before the change.
 * @param patch - Toggles to change; absent ones keep their value.
 * @returns The toggles after the change.
 */
export function applyAutomationPatch(
  current: SessionAutomation,
  patch: SessionAutomationPatch,
): SessionAutomation {
  return {
    fixCiFailures: patch.fixCiFailures ?? current.fixCiFailures,
    fixReviewComments: patch.fixReviewComments ?? current.fixReviewComments,
    archiveOnMerge: patch.archiveOnMerge ?? current.archiveOnMerge,
    autoReview: patch.autoReview ?? current.autoReview,
  };
}

/** Label and tooltip of each toggle, as the side panel shows them. */
export const SESSION_AUTOMATION_INFO: Readonly<
  Record<keyof SessionAutomation, { label: string; description: string }>
> = {
  fixCiFailures: {
    label: 'Automatically fix CI failures',
    description: `Pushes a fix when a check fails, up to ${String(MAX_AUTO_FIX_ATTEMPTS)} tries.`,
  },
  fixReviewComments: {
    label: 'Automatically fix review comments',
    description: 'Sends review comments to the agent, which pushes a fix.',
  },
  archiveOnMerge: {
    label: 'Archive on merge',
    description: 'Archives the session when its pull request is merged.',
  },
  autoReview: {
    label: 'Auto review',
    description: 'Reviews the pull request when it opens and after each push.',
  },
};

/** Most failing checks a `ci_failure` prompt source names. */
export const MAX_PROMPT_SOURCE_CHECKS = 20;

/** Fields shared by the prompt sources about a pull request. */
const pullRequestNumber = z.int().min(1);

/**
 * Why a worker no longer goes on by itself, in a `worker_waiting` prompt
 * source.
 *
 * @remarks
 * The worker's activity when the server wrote the prompt: `needs_input` (a
 * permission request waits for the user), `idle` (its turn ended and no
 * prompt is queued: it waits for instructions) or `failed` (its turn or the
 * session failed: it waits for a decision).
 */
export const WORKER_WAITING_REASONS = ['needs_input', 'idle', 'failed'] as const;

/** Schema of why a worker waits. */
export const WorkerWaitingReasonSchema = z.enum(WORKER_WAITING_REASONS);

/** Why a worker waits, see {@link WORKER_WAITING_REASONS}. */
export type WorkerWaitingReason = z.infer<typeof WorkerWaitingReasonSchema>;

/**
 * Schema of the source of a prompt the user did not type.
 *
 * @remarks
 * Carried by the `session.prompt` command and copied by the runner into
 * `user.message`, so the timeline shows where the prompt comes from. Absent
 * means the user typed it. The prompt's `text` stays what the agent reads;
 * the source only describes it:
 * - `ci_failure`: the checks named in `checks` failed on `headCommit`
 *   ("Automatically fix CI failures"); `attempt` counts from 1;
 * - `merge_conflict`: the pull request conflicts with `baseRef` (same
 *   toggle);
 * - `review_comments`: the comments of a review that asked for changes,
 *   sent by "Automatically fix review comments" or by the user from the
 *   Review panel. `origin` is `built_in` for a built-in review run
 *   (`reviewId` names it) or `host` for reviews written on the git host
 *   (`reviewId` is null);
 * - `review_request`: asks a reviewer session to review `headCommit` of a
 *   pull request, for the review run `reviewId`. The runner answers with
 *   `review.submitted` naming the same run;
 * - `orchestrator`: a message of the orchestrator session `sessionId` to a
 *   worker: its first prompt (`create_worker`) or a later one
 *   (`message_worker`). The worker's chat shows it with the orchestrator as
 *   its author, never as a bubble of the user;
 * - `worker_waiting`: tells an orchestrator session that the worker
 *   `sessionId`, which it created, no longer goes on by itself (`reason`).
 *   `title` is the worker's title then, so the line reads without a lookup;
 *   `notificationId` names the `needs_input` notification the server
 *   created for the user at the same time, or is null. The orchestrator's
 *   chat shows a line that links to the worker;
 * - `automation`: the prompt of a run (`runId`) of the scheduled automation
 *   `automationId` (see `scheduled-automations.ts`), the first prompt of
 *   the worker session the run created. `name` is the automation's name
 *   then, so the line reads without a lookup.
 *
 * The server sends a source only to a runner that announced `prompt.source`
 * (an older runner would drop it and record the prompt as the user's), the
 * `orchestrator` and `worker_waiting` kinds only to one that also announced
 * `orchestrator.prompts`, and `automation` only to one that also announced
 * `automation.prompts` (a runner cannot parse a command whose source it does
 * not know).
 */
export const PromptSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ci_failure'),
    pullRequestNumber,
    /** Head commit the checks failed on. */
    headCommit: GitShaSchema,
    /** Which try this is, from 1 to {@link MAX_AUTO_FIX_ATTEMPTS}. */
    attempt: z.int().min(1).max(MAX_AUTO_FIX_ATTEMPTS),
    /** Names of the failing checks, at most {@link MAX_PROMPT_SOURCE_CHECKS}. */
    checks: z.array(z.string().min(1).max(255)).max(MAX_PROMPT_SOURCE_CHECKS),
  }),
  z.object({
    kind: z.literal('merge_conflict'),
    pullRequestNumber,
    /** Base branch the pull request conflicts with. */
    baseRef: GitRefTextSchema,
    /** Which try this is, from 1 to {@link MAX_AUTO_FIX_ATTEMPTS}. */
    attempt: z.int().min(1).max(MAX_AUTO_FIX_ATTEMPTS),
  }),
  z.object({
    kind: z.literal('review_comments'),
    pullRequestNumber,
    /** `built_in`: a review run of the product; `host`: reviews on the git host. */
    origin: z.enum(['built_in', 'host']),
    /** The review run, for a built-in review; null for host reviews. */
    reviewId: IdSchema.nullable(),
    /** How many comments the prompt carries. */
    commentCount: z.int().min(0),
  }),
  z.object({
    kind: z.literal('review_request'),
    /** The review run the reviewer session works for. */
    reviewId: IdSchema,
    pullRequestNumber,
    /** Head commit to review. */
    headCommit: GitShaSchema,
  }),
  z.object({
    kind: z.literal('orchestrator'),
    /** The orchestrator session that sent the message. */
    sessionId: IdSchema,
  }),
  z.object({
    kind: z.literal('worker_waiting'),
    /** The worker session that waits. */
    sessionId: IdSchema,
    /** The worker's title when the prompt was written. */
    title: z.string().min(1).max(MAX_SESSION_TITLE_LENGTH),
    reason: WorkerWaitingReasonSchema,
    /** The user's `needs_input` notification about the same wait, or null. */
    notificationId: IdSchema.nullable(),
  }),
  z.object({
    kind: z.literal('worker_report'),
    /** Stable receipt for the batch of reports carried by this prompt. */
    deliveryId: IdSchema,
  }),
  z.object({
    kind: z.literal('automation'),
    /** The scheduled automation. */
    automationId: IdSchema,
    /** The run that created the session. */
    runId: IdSchema,
    /** The automation's name when the run started. */
    name: z.string().min(1).max(MAX_AUTOMATION_NAME_LENGTH),
  }),
]);

/** The source of a prompt the user did not type, see {@link PromptSourceSchema}. */
export type PromptSource = z.infer<typeof PromptSourceSchema>;

/** Kind of a prompt source. */
export type PromptSourceKind = PromptSource['kind'];

/** Every prompt source kind. */
export const PROMPT_SOURCE_KINDS = [
  'ci_failure',
  'merge_conflict',
  'review_comments',
  'review_request',
  'orchestrator',
  'worker_waiting',
  'worker_report',
  'automation',
] as const satisfies readonly PromptSourceKind[];

/**
 * Source kinds a runner knows only when it announced `orchestrator.prompts`,
 * on top of `prompt.source`.
 */
export const ORCHESTRATOR_PROMPT_SOURCE_KINDS = [
  'orchestrator',
  'worker_waiting',
  'worker_report',
] as const satisfies readonly PromptSourceKind[];

/**
 * Source kinds a runner knows only when it announced `automation.prompts`,
 * on top of `prompt.source`.
 */
export const AUTOMATION_PROMPT_SOURCE_KINDS = [
  'automation',
] as const satisfies readonly PromptSourceKind[];

/**
 * Source kinds of an automatic fix: while such a prompt waits or runs, the
 * session's pull request shows `autoFixInProgress` ({@link activeAutoFix}).
 */
export const AUTO_FIX_SOURCE_KINDS = [
  'ci_failure',
  'merge_conflict',
  'review_comments',
] as const satisfies readonly PromptSourceKind[];

/** The source of an automatic fix prompt. */
export type AutoFixSource = Extract<PromptSource, { kind: (typeof AUTO_FIX_SOURCE_KINDS)[number] }>;

/**
 * Tells whether a prompt source is an automatic fix.
 *
 * @param source - Source of a prompt; null or undefined for a prompt the user typed.
 * @returns True for the kinds of {@link AUTO_FIX_SOURCE_KINDS}.
 */
export function isAutoFixSource(source: PromptSource | null | undefined): source is AutoFixSource {
  return (
    source !== null &&
    source !== undefined &&
    (AUTO_FIX_SOURCE_KINDS as readonly string[]).includes(source.kind)
  );
}

/**
 * Returns the line the timeline shows for a prompt with a source, instead of
 * a user bubble.
 *
 * @remarks
 * For an `orchestrator` source this is the author's name: the chat shows
 * the message itself after it.
 *
 * @param source - The prompt's source.
 * @returns For example "CI failed on PR #95", "speed-trap needs your input",
 *   or "Scheduled run: Nightly triage".
 */
export function promptSourceLabel(source: PromptSource): string {
  switch (source.kind) {
    case 'ci_failure':
      return `CI failed on PR #${String(source.pullRequestNumber)}`;
    case 'merge_conflict':
      return `PR #${String(source.pullRequestNumber)} conflicts with ${source.baseRef}`;
    case 'review_comments':
      return `Review comments on PR #${String(source.pullRequestNumber)}`;
    case 'review_request':
      return `Review requested for PR #${String(source.pullRequestNumber)}`;
    case 'orchestrator':
      return SESSION_ROLE_LABELS.orchestrator;
    case 'automation':
      return `Scheduled run: ${source.name}`;
    case 'worker_report':
      return 'Worker reports';
    case 'worker_waiting':
      switch (source.reason) {
        case 'needs_input':
          return `${source.title} needs your input`;
        case 'idle':
          return `${source.title} is waiting for instructions`;
        case 'failed':
          return `${source.title} failed`;
      }
  }
}

/** The automatic fix a session is busy with, from {@link activeAutoFix}. */
export interface ActiveAutoFix {
  /** Command id of the fix prompt. */
  commandId: string;
  /** What the fix addresses. */
  source: AutoFixSource;
  /** Turn running the prompt, or null while it is still queued. */
  turnId: string | null;
  /** Seq of the prompt's `user.message`. */
  seq: number;
}

/**
 * Finds the automatic fix a session is busy with, from its events.
 *
 * @remarks
 * An automatic fix is in progress from the `user.message` of a prompt whose
 * source is an automatic fix until its turn completes, the prompt is
 * cancelled, or the session is detached or ends. This is what
 * `SessionPullRequest.autoFixInProgress` means; the server projects it
 * event by event and can recompute it with this fold. A `turn.started`
 * without `commandId` (written before the field existed) starts the oldest
 * queued prompt, as in `queuedPrompts`.
 *
 * @param events - The session's events, in seq order.
 * @returns The fix whose turn runs, else the oldest queued one, else null.
 */
export function activeAutoFix(events: readonly SessionEvent[]): ActiveAutoFix | null {
  interface Prompt {
    commandId: string;
    source: PromptSource | null;
    seq: number;
  }
  let queue: Prompt[] = [];
  let running: (Prompt & { turnId: string }) | null = null;
  for (const event of events) {
    switch (event.type) {
      case 'user.message':
        queue.push({
          commandId: event.payload.commandId,
          source: event.payload.source ?? null,
          seq: event.seq,
        });
        break;
      case 'turn.started': {
        const { commandId, turnId } = event.payload;
        const prompt =
          commandId === undefined ? queue[0] : queue.find((item) => item.commandId === commandId);
        queue = queue.filter((item) => item !== prompt);
        running = prompt === undefined ? null : { ...prompt, turnId };
        break;
      }
      case 'turn.completed':
        if (running?.turnId === event.payload.turnId) running = null;
        break;
      case 'prompt.cancelled': {
        const { commandId } = event.payload;
        queue = queue.filter((item) => item.commandId !== commandId);
        break;
      }
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        queue = [];
        running = null;
        break;
      default:
        break;
    }
  }
  if (running !== null && isAutoFixSource(running.source)) {
    return {
      commandId: running.commandId,
      source: running.source,
      turnId: running.turnId,
      seq: running.seq,
    };
  }
  for (const prompt of queue) {
    if (isAutoFixSource(prompt.source)) {
      return { commandId: prompt.commandId, source: prompt.source, turnId: null, seq: prompt.seq };
    }
  }
  return null;
}
