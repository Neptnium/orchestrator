import { AGENT_ACCOUNT_REVOKED } from './agent-account-selection.js';
import { z } from 'zod';
import { SandboxResumeEventSchema, SandboxSleepingEventSchema } from './sandbox-idle.js';
import { SessionRestartedPayloadSchema } from './orchestrator-lifecycle.js';
import { SessionRecoveringPayloadSchema } from './recovery.js';
import {
  AgentEffortSchema,
  AgentOptionsSchema,
  AgentModelSchema,
  ApprovalModeSchema,
  MAX_AGENT_MODELS,
  ModelIdSchema,
} from './agent.js';
import { ArtifactRefSchema } from './artifacts.js';
import { AttachmentListSchema } from './attachments.js';
import { PromptQueueOrderSchema } from './prompt-queue.js';
import { PromptSourceSchema } from './automation.js';
import { WorkerActivityPayloadSchema, WorkerReportPayloadSchema } from './worker-reports.js';
import {
  BrowserCloseReasonSchema,
  BrowserNavigationSourceSchema,
  BrowserViewportSchema,
  MAX_BROWSER_TITLE_LENGTH,
  MAX_BROWSER_URL_LENGTH,
} from './browser.js';
import {
  AgentDriverIdSchema,
  IdSchema,
  LocalIdSchema,
  MAX_SESSION_TITLE_LENGTH,
  SeqSchema,
  TimestampSchema,
} from './common.js';
import {
  consistentPushedCommits,
  GitRefTextSchema,
  GitShaSchema,
  MAX_PUSHED_COMMITS,
  PushedCommitSchema,
} from './git.js';
import {
  MAX_PULL_REQUEST_BODY_LENGTH,
  MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH,
  MAX_PULL_REQUEST_TITLE_LENGTH,
  PullRequestErrorCodeSchema,
  PullRequestLinkOriginSchema,
} from './pull-requests.js';
import { consistentReviewResult, reviewResultShape } from './reviews.js';
import {
  consistentScriptFinished,
  consistentScriptOrigin,
  MAX_SCRIPT_COMMAND_LENGTH,
  MAX_SCRIPT_TIME_LIMIT_MINUTES,
  MAX_SCRIPT_TITLE_LENGTH,
  ScriptOriginSchema,
  ScriptOutcomeSchema,
} from './scripts.js';
import {
  ChangedFileSchema,
  consistentFilesChanged,
  MAX_CHANGED_FILES,
  MAX_PLAN_ENTRIES,
  MAX_TOOL_PATHS,
  PlanEntrySchema,
  TaskEndStatusSchema,
  TaskKindSchema,
  ToolFileLinesSchema,
  ToolPathSchema,
} from './timeline.js';
import {
  HandoffEventPayloadSchema,
  SessionContinuationLinkPayloadSchema,
  SessionTransferredPayloadSchema,
} from './session-handoff.js';
import { usageSnapshotShape } from './usage.js';

/*
 * Session events: the append-only history of a session.
 *
 * Each event has a `type` and a `payload` whose shape depends on the type.
 * Some types are written only by the server (before a runner owns the session
 * or after the session ended), the others only by the runner. See
 * ARCHITECTURE.md, "Event log and resend protocol".
 *
 * Compatibility: `session_events` is append-only, so every stored event must
 * keep parsing. A field added to an existing payload is `.optional()`, never
 * `.default()`: the server compares a resent event with the stored JSON as
 * is, and a default would make an event stored before the field existed
 * differ from its parsed resend (a false `seq_conflict`).
 *
 * Redaction: a payload must stay valid once `SecretRedactor` replaced a
 * known secret in its free-form text. So a string with a format (a URL, a
 * strict branch name) does not belong in a payload unless the redactor
 * keeps it as an identifier: branch names here are plain text
 * (`GitRefTextSchema`), and no payload carries a checked URL (the address of
 * a page the browser shows is plain bounded text, `browser.navigated`).
 */

/**
 * Kinds of tool call (the ACP tool kinds). Approval modes decide by kind, see
 * {@link decideApproval}.
 */
export const TOOL_KINDS = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'fetch',
  'think',
  'other',
] as const;

/** Schema of a tool kind. */
export const ToolKindSchema = z.enum(TOOL_KINDS);

/** Kind of a tool call, see {@link TOOL_KINDS}. */
export type ToolKind = z.infer<typeof ToolKindSchema>;

/**
 * Who resolved a permission request: the `user`, the session's approval mode
 * (`approval_mode`, see {@link decideApproval}), or nobody because the turn
 * or the session ended while it waited (`cancelled`).
 */
export const PERMISSION_RESOLUTION_SOURCES = ['user', 'approval_mode', 'cancelled'] as const;

/** Longest reason kept in an `action.refused` event, in characters. */
export const MAX_ACTION_REFUSAL_REASON_LENGTH = 2000;

/** Payload schemas, one per event type. */
export const EventPayloadSchemas = {
  /** Written by the server when the session is created. Always seq 1. */
  'session.created': z.object({
    name: z.string(),
    repoUrl: z.string().nullable(),
    driver: AgentDriverIdSchema,
    sandboxId: IdSchema,
    /** Model asked at creation; `null` or absent: the driver's default. */
    model: ModelIdSchema.nullable().optional(),
    /** Effort asked at creation; `null` or absent: the default. */
    effort: AgentEffortSchema.nullable().optional(),
    /** Approval mode at creation; absent: `LEGACY_APPROVAL_MODE`. */
    approvalMode: ApprovalModeSchema.optional(),
    /** Agent options at creation; absent: none. */
    agentOptions: AgentOptionsSchema.optional(),
  }),
  /** A committed ownership change, sequenced by the runner or during termination. */
  'session.transferred': SessionTransferredPayloadSchema,
  'session.handoff': HandoffEventPayloadSchema,
  'session.continued_from': SessionContinuationLinkPayloadSchema,
  'session.continued_in': SessionContinuationLinkPayloadSchema,
  /** Written by the server before attaching the conversation to a new sandbox. */
  'session.restarted': SessionRestartedPayloadSchema,
  /** Written by the runner once the workspace is prepared and the driver started. */
  'session.sleeping': SandboxSleepingEventSchema,
  'session.resume_result': SandboxResumeEventSchema,
  'session.ready': z.object({
    workdir: z.string(),
    driver: AgentDriverIdSchema,
    runnerVersion: z.string(),
  }),
  /**
   * Written by the runner when it applied a `session.configure` command. The
   * payload is the whole configuration in effect from now on: the approval
   * mode for permission requests raised after this event, the model and
   * effort from the next `turn.started` (a running turn keeps its own).
   */
  'session.configured': z.object({
    /** The `session.configure` command applied. */
    commandId: IdSchema,
    /** Model; `null`: the driver's default. */
    model: ModelIdSchema.nullable(),
    /** Effort; `null`: the default. */
    effort: AgentEffortSchema.nullable(),
    approvalMode: ApprovalModeSchema,
    /**
     * Agent options (only those that are on) from the next `turn.started`;
     * absent from runners without `agent_options`, whose sessions have none.
     */
    agentOptions: AgentOptionsSchema.optional(),
  }),
  /**
   * Written by the runner with the models its driver really offers, after
   * `session.ready` and whenever the list changes. Wins over the server's
   * static list for this driver (see `DriverInfo.modelsSource`).
   */
  'agent.models': z.object({
    driver: AgentDriverIdSchema,
    models: z.array(AgentModelSchema).max(MAX_AGENT_MODELS),
    /** Model the session runs now (its own choice or what the default resolved to), if known. */
    currentModelId: ModelIdSchema.nullable(),
  }),
  /** Written by the runner before cloning the repository. */
  'workspace.cloning': z.object({ repoUrl: z.string() }),
  /** Written by the runner when the workspace is ready (cloned or empty). */
  'workspace.ready': z.object({
    path: z.string(),
    repoUrl: z.string().nullable(),
    commit: z.string().nullable(),
  }),
  /**
   * Written by the runner when it accepts a prompt command, so the prompt is
   * part of the history. The prompt is queued until the `turn.started` with
   * the same `commandId`, or dropped by a `prompt.cancelled`.
   */
  'user.message': z.object({
    commandId: IdSchema,
    /** Account that sent the prompt, when it was sent on behalf of a user. */
    authorId: IdSchema.optional(),
    text: z.string(),
    /** Files attached to the prompt; absent: none. */
    attachments: AttachmentListSchema.optional(),
    /**
     * Where the prompt comes from when the user did not type it (an
     * automatic fix, review comments, a review request), copied from the
     * command; absent: the user typed it.
     */
    source: PromptSourceSchema.optional(),
  }),
  /**
   * Written by the runner when a queued prompt is dropped before its turn
   * started: on the user's request (`session.cancel_prompt`) or because the
   * session was detached with prompts still queued.
   */
  'prompt.cancelled': z.object({
    /** Command id of the prompt (as in its `user.message`). */
    commandId: IdSchema,
    reason: z.enum(['user', 'detached', 'handoff', 'budget_exhausted', 'admission_unavailable']),
    /** Account that requested cancellation; absent for older runners or automatic cancellation. */
    actorId: IdSchema.optional(),
  }),
  /** Replaces a waiting prompt's text and attachments, preserving its original author. */
  'prompt.edited': z.object({
    /** Id of the edit command. */
    commandId: IdSchema,
    promptCommandId: IdSchema,
    actorId: IdSchema,
    text: z.string(),
    attachments: AttachmentListSchema,
  }),
  /** Replaces the order of the waiting prompts. */
  'prompts.reordered': z.object({
    /** Id of the reorder command. */
    commandId: IdSchema,
    actorId: IdSchema,
    promptCommandIds: PromptQueueOrderSchema,
  }),
  /** Written by the runner when the driver starts processing a prompt (the prompt leaves the queue). */
  'turn.started': z.object({
    turnId: LocalIdSchema,
    /**
     * Command id of the prompt this turn runs. Absent in events written
     * before it existed: prompts then start in `user.message` order.
     */
    commandId: IdSchema.optional(),
  }),
  /** A chunk of assistant text. Chunks with the same `messageId` are concatenated in order. */
  'assistant.delta': z.object({
    turnId: LocalIdSchema,
    messageId: LocalIdSchema,
    text: z.string(),
  }),
  /** A chunk of the agent's visible reasoning, when the agent exposes it. */
  'reasoning.delta': z.object({
    turnId: LocalIdSchema,
    messageId: LocalIdSchema,
    text: z.string(),
  }),
  /**
   * The agent started a tool call. `title` may be a placeholder the agent
   * replaces later (`tool.updated`).
   */
  'tool.call': z.object({
    turnId: LocalIdSchema,
    toolCallId: LocalIdSchema,
    /** The agent's own tool name (`Write`, `Bash`, `commandExecution`). */
    name: z.string(),
    title: z.string(),
    kind: ToolKindSchema,
    input: z.unknown(),
    /** Shell command an `execute` tool runs; absent: none or not known yet. */
    command: z.string().optional(),
    /** The agent's short description of the call ("List sessions"); absent: none. */
    description: z.string().optional(),
    /** Files the call touches, as the agent reported them; absent: none known. */
    paths: z.array(ToolPathSchema).max(MAX_TOOL_PATHS).optional(),
  }),
  /**
   * A running tool call's display changed (the agent replaced a placeholder
   * title, or completed the input it streams). Absent fields keep their
   * value; a present field replaces it. The kind never changes: approval
   * modes decide by the kind of the `tool.call`.
   */
  'tool.updated': z.object({
    turnId: LocalIdSchema,
    toolCallId: LocalIdSchema,
    title: z.string().optional(),
    input: z.unknown().optional(),
    command: z.string().optional(),
    description: z.string().optional(),
    paths: z.array(ToolPathSchema).max(MAX_TOOL_PATHS).optional(),
  }),
  /** A tool call finished. `output` may be truncated; the full text is then in the blob store. */
  'tool.result': z.object({
    turnId: LocalIdSchema,
    toolCallId: LocalIdSchema,
    status: z.enum(['completed', 'failed']),
    output: z.string(),
    truncated: z.boolean().default(false),
    blobKey: z.string().nullable().default(null),
    /** Exit code of a command; absent: not a command, or not reported. */
    exitCode: z.int().optional(),
    /** Lines the tool wrote, per file; absent: none known. */
    files: z.array(ToolFileLinesSchema).max(MAX_TOOL_PATHS).optional(),
  }),
  /**
   * The agent's plan changed. Replaces the whole plan with this `planId`; an
   * empty `entries` removes it. Written during a turn (`turnId`), or outside
   * one when the agent reports it between turns (`null`).
   */
  'plan.updated': z.object({
    turnId: LocalIdSchema.nullable(),
    /** Which plan (`DEFAULT_PLAN_ID` for a driver with a single plan). */
    planId: LocalIdSchema,
    /** Steps in order, with their status. */
    entries: z.array(PlanEntrySchema).max(MAX_PLAN_ENTRIES),
    /** The agent's note about the plan (Codex), or null. */
    explanation: z.string().nullable(),
  }),
  /**
   * The agent left a task running in the background (a command, a
   * sub-agent). It runs until `task.ended`, or until the session is
   * detached or ends.
   */
  'task.started': z.object({
    /** Task id, unique in the session (the driver's task or process id). */
    taskId: LocalIdSchema,
    /** Turn that started it, or null. */
    turnId: LocalIdSchema.nullable(),
    /** Tool call that started it, or null. */
    toolCallId: LocalIdSchema.nullable(),
    kind: TaskKindSchema,
    /** What the task does, as the strip shows it. */
    title: z.string(),
    /** Command, for a `shell` task; else null. */
    command: z.string().nullable(),
    /** Whether `session.stop_task` can stop it. */
    canStop: z.boolean(),
  }),
  /** A running background task reported progress. Absent fields keep their value. */
  'task.updated': z.object({
    taskId: LocalIdSchema,
    title: z.string().optional(),
    /** Latest progress line; null clears it. */
    summary: z.string().nullable().optional(),
  }),
  /** A background task ended. */
  'task.ended': z.object({
    taskId: LocalIdSchema,
    status: TaskEndStatusSchema,
    /** Exit code of a `shell` task, when known. */
    exitCode: z.int().nullable(),
    /** Last progress line or result summary, or null. */
    summary: z.string().nullable(),
    /** The `session.stop_task` command that stopped it, or null. */
    commandId: IdSchema.nullable(),
  }),
  /**
   * The files a turn changed, computed by the runner from the workspace's git
   * state, written just before `turn.completed` when at least one file
   * changed. `totalFiles` and the line totals count every changed file, also
   * those beyond the listed ones.
   */
  'files.changed': z
    .object({
      turnId: LocalIdSchema,
      /** Changed files, by path. */
      files: z.array(ChangedFileSchema).max(MAX_CHANGED_FILES),
      totalFiles: z.int().min(0),
      linesAdded: z.int().min(0),
      linesRemoved: z.int().min(0),
    })
    .refine(consistentFilesChanged, 'Totals smaller than the listed files'),
  /**
   * The agent account's usage, as the driver reports it: the whole snapshot,
   * written whenever it differs from the last one written for the session.
   */
  'usage.updated': z.object(usageSnapshotShape),
  /**
   * Written by the runner once, when it first checked out the session's
   * branch (the `branch` of `session.attach`): created from `baseBranch` at
   * `baseCommit`, or taken from the remote when it already had the branch
   * (`baseCommit` is then its head).
   */
  'branch.created': z.object({
    /** The session's branch. */
    branch: GitRefTextSchema,
    /** Branch it starts from, or null for the repository's default. */
    baseBranch: GitRefTextSchema.nullable(),
    /** Commit it starts from, or null in a repository without commits. */
    baseCommit: GitShaSchema.nullable(),
  }),
  /**
   * Written by the runner when it sees that the session's branch moved on
   * the remote after a push from the sandbox. `commitCount` counts the
   * commits the push added (reachable from `headCommit` and not from
   * `previousCommit`, or not from the base for a first push); `commits`
   * lists the newest of them, newest first. In a forced push, a commit that
   * rewrites one the push removed names it in `replaces`.
   */
  'branch.pushed': z
    .object({
      branch: GitRefTextSchema,
      /** Commit the branch points at on the remote now. */
      headCommit: GitShaSchema,
      /** Commit it pointed at before, or null for the first push. */
      previousCommit: GitShaSchema.nullable(),
      /** True when `previousCommit` is not an ancestor of `headCommit` (a forced push). */
      forced: z.boolean(),
      commitCount: z.int().min(0),
      commits: z.array(PushedCommitSchema).max(MAX_PUSHED_COMMITS),
    })
    .refine(
      (push) => push.commitCount >= push.commits.length,
      'commitCount smaller than the listed commits',
    )
    .refine(
      consistentPushedCommits,
      'Only a forced push replaces commits, each at most once and never a listed one',
    ),
  /**
   * Written by the runner when the agent asks to open a pull request for
   * the session's branch (through the runner's tool). The server opens it
   * and answers with a `session.link_pull_request` or
   * `session.fail_pull_request` command naming `requestId`. The request
   * cannot name a head or a base: the server uses the session's branch and
   * the project's default branch.
   */
  'pull_request.requested': z.object({
    /** Id of the request, chosen by the runner, unique in the session. */
    requestId: LocalIdSchema,
    /** Turn the agent asked in, or null. */
    turnId: LocalIdSchema.nullable(),
    /** Tool call that asked, or null. */
    toolCallId: LocalIdSchema.nullable(),
    title: z.string().min(1).max(MAX_PULL_REQUEST_TITLE_LENGTH),
    /** Description (Markdown); may be empty. */
    body: z.string().max(MAX_PULL_REQUEST_BODY_LENGTH),
    draft: z.boolean(),
  }),
  /**
   * Written by the runner when it applied a `session.link_pull_request`
   * command: a pull request is now linked to the session. The record of the
   * timeline only: the server keeps the link, and the pull request's page
   * and state, in its own rows (`SessionSummary.pullRequest`).
   */
  'pull_request.linked': z.object({
    /** The `session.link_pull_request` command applied. */
    commandId: IdSchema,
    /** The agent's request this answers, or null. */
    requestId: LocalIdSchema.nullable(),
    origin: PullRequestLinkOriginSchema,
    /** Number of the pull request in its repository. */
    number: z.int().min(1),
    title: z.string().max(MAX_PULL_REQUEST_TITLE_LENGTH),
    draft: z.boolean(),
    /** Head branch, as the git host reports it. */
    headRef: GitRefTextSchema,
    /** Base branch, as the git host reports it. */
    baseRef: GitRefTextSchema,
  }),
  /**
   * Written by the runner when it applied a `session.fail_pull_request`
   * command: the pull request the agent asked for could not be opened.
   */
  'pull_request.failed': z.object({
    /** The `session.fail_pull_request` command applied. */
    commandId: IdSchema,
    /** The agent's request this answers. */
    requestId: LocalIdSchema,
    code: PullRequestErrorCodeSchema,
    /** Reason, for the agent and the user. */
    message: z.string().max(MAX_PULL_REQUEST_ERROR_MESSAGE_LENGTH),
  }),
  /**
   * Written by the runner of a reviewer session when its agent submits the
   * result of a review (through the runner's tool), during the turn of the
   * prompt whose source is `review_request`. The server completes the
   * review run `reviewId` with it.
   */
  'review.submitted': z
    .object({
      /** The review run, from the source of the turn's prompt. */
      reviewId: IdSchema,
      /** Turn the agent submitted in. */
      turnId: LocalIdSchema,
      ...reviewResultShape,
    })
    .refine(consistentReviewResult, 'An approval has no blocking comment'),
  /**
   * Written by the runner of an orchestrator session when the server
   * created the worker its agent asked for (the `create_worker` tool, see
   * `orchestrator.ts`). The record of the timeline only ("Spawned N
   * agents"): the worker's parent link and its state live in the server's
   * rows, and the worker's state now is read from its session, not from
   * this event.
   */
  'worker.spawned': z.object({
    /** The `orchestrator.request` that created the worker. */
    requestId: IdSchema,
    /** Turn the agent asked in, or null. */
    turnId: LocalIdSchema.nullable(),
    /** Tool call that asked, or null when the runner cannot tell. */
    toolCallId: LocalIdSchema.nullable(),
    /** The worker session. */
    workerSessionId: IdSchema,
    /** The worker's title when it was created. */
    title: z.string().min(1).max(MAX_SESSION_TITLE_LENGTH),
    driver: AgentDriverIdSchema,
    /** Model the worker starts with; null: the driver's default. */
    model: ModelIdSchema.nullable(),
    /** Effort the worker starts with; null: the default. */
    effort: AgentEffortSchema.nullable(),
    /** Approval mode the server gave the worker (see `capWorkerApprovalMode`). */
    approvalMode: ApprovalModeSchema,
    /** The worker's branch, or null when it has none. */
    branch: GitRefTextSchema.nullable(),
  }),
  /**
   * Written by the runner when it started the session's browser: on the
   * agent's first use of its browser tool, or on a user's `navigate`
   * command. One browser per session at a time. It stays open until
   * `browser.closed`, or until the session is detached or ends.
   */
  'browser.opened': z.object({
    /** Viewport of the page, in CSS pixels. */
    viewport: BrowserViewportSchema,
  }),
  /**
   * Written by the runner when the page the browser shows changed: a
   * navigation committed (the history API included), the agent moved to
   * another page of the browser, or the page's title changed. At most one
   * per `BROWSER_NAVIGATED_MIN_INTERVAL_MS`, with the latest state.
   */
  'browser.navigated': z.object({
    /**
     * Address of the page: plain text, cut to its maximum, not a checked
     * URL, so the event stays valid once a known secret in it is replaced.
     */
    url: z.string().min(1).max(MAX_BROWSER_URL_LENGTH),
    /** Title of the page; empty when it has none. */
    title: z.string().max(MAX_BROWSER_TITLE_LENGTH),
    /** Whether the page's history has an entry before this one. */
    canGoBack: z.boolean(),
    /** Whether the page's history has an entry after this one. */
    canGoForward: z.boolean(),
    /** `user`: a command of the Browser panel; `agent`: anything else. */
    source: BrowserNavigationSourceSchema,
  }),
  /**
   * Written by the runner when the agent starts driving the browser
   * (`active: true`, at a browser tool call while it was not) and when it
   * stopped (`active: false`, `BROWSER_AGENT_IDLE_MS` after its last
   * browser tool call, or before `turn.completed`). The "Agent is browsing"
   * indicator; closing the browser ends it without an event.
   */
  'browser.agent_browsing': z.object({
    active: z.boolean(),
    /** Turn the agent browses in, or null. */
    turnId: LocalIdSchema.nullable(),
  }),
  /** Written by the runner when the session's browser closed while the session goes on. */
  'browser.closed': z.object({ reason: BrowserCloseReasonSchema }),
  /**
   * Written by the runner when the server tells it (`session.network_denied`)
   * that the egress proxy refused a connection of the sandbox: the host is
   * not on the sandbox's allowlist (`restricted` mode, see `egress.ts`). At
   * most one per host and port a minute; the command that failed shows the
   * proxy's refusal itself (`403`).
   */
  'network.denied': z.object({
    /** Destination host, normalized (`normalizeEgressHost`). */
    host: z.string().min(1).max(255),
    port: z.int().min(1).max(65_535),
  }),
  /**
   * Written by the runner when it starts a script run: a Setup step (before
   * the agent starts), a Cleanup step (while the session is detached) or a
   * command cue the user ran (`session.run_script`); see `scripts.ts`. It
   * runs until the `script.finished` with the same `runId`, or until the
   * session ends.
   */
  'script.started': z
    .object({
      /** Run id, chosen by the runner, unique in the session. */
      runId: LocalIdSchema,
      origin: ScriptOriginSchema,
      /** The step's name, "Step N", or the cue's name. */
      title: z.string().min(1).max(MAX_SCRIPT_TITLE_LENGTH),
      /** The shell command, as run with `/bin/sh -c`. */
      command: z.string().min(1).max(MAX_SCRIPT_COMMAND_LENGTH),
      /** The run's time limit, in minutes. */
      timeLimitMinutes: z.int().min(1).max(MAX_SCRIPT_TIME_LIMIT_MINUTES),
    })
    .refine((payload) => consistentScriptOrigin(payload.origin), 'Step outside its phase'),
  /**
   * Written by the runner when a script run ended. `output` may be
   * truncated: the full text is then in the blob store, as for
   * `tool.result` (only the server sets `blobKey`).
   */
  'script.finished': z
    .object({
      runId: LocalIdSchema,
      outcome: ScriptOutcomeSchema,
      /** Exit code; null when the process ended by a signal or never started. */
      exitCode: z.int().nullable(),
      /** How long it ran, in milliseconds. */
      durationMs: z.int().min(0),
      /** Standard output and error, interleaved, as the run wrote them. */
      output: z.string(),
      /** True when `output` is not the whole output. */
      truncated: z.boolean(),
      /** Blob of the whole output, set by the server; a runner sends null. */
      blobKey: z.string().nullable(),
    })
    .refine(consistentScriptFinished, 'Outcome and exit code disagree'),
  /**
   * Written by the runner when its agent saved a file as an artifact
   * (through the runner's tool), once the upload succeeded. The record of
   * the timeline only: the artifact and its bytes live in the server's rows
   * and blob store, and the server refuses the event when the artifact is
   * not one of the session's.
   */
  'artifact.created': z.object({
    artifact: ArtifactRefSchema,
    /** Turn the agent saved it in, or null. */
    turnId: LocalIdSchema.nullable(),
    /** Tool call that saved it, or null. */
    toolCallId: LocalIdSchema.nullable(),
  }),
  /** Explicit coordination report recorded in the sandbox. */
  'worker.report': WorkerReportPayloadSchema,
  /** Activity observed by the runner at a structured boundary. */
  'worker.activity': WorkerActivityPayloadSchema,
  /** The agent asks the user for permission. The turn waits for `permission.resolved`. */
  'permission.requested': z.object({
    turnId: LocalIdSchema,
    requestId: LocalIdSchema,
    toolCallId: LocalIdSchema.nullable(),
    title: z.string(),
    description: z.string().nullable(),
    /**
     * True when the agent's own judgement (Claude Code's auto mode, in
     * `auto`) asks: the person answers, the fixed rule never does, so the
     * server notifies whatever the rule would allow. Absent otherwise.
     */
    agentDecides: z.literal(true).optional(),
    options: z
      .array(
        z.object({
          optionId: LocalIdSchema,
          label: z.string(),
          kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
        }),
      )
      .min(1),
  }),
  /**
   * A permission request was answered by the user, resolved by the session's
   * approval mode right after it was raised, or cancelled with its turn.
   */
  'permission.resolved': z.object({
    turnId: LocalIdSchema,
    requestId: LocalIdSchema,
    decision: z.enum(['allow', 'deny']),
    optionId: LocalIdSchema.nullable(),
    source: z.enum(PERMISSION_RESOLUTION_SOURCES),
  }),
  /** A turn finished. The session is ready for the next prompt. */
  'turn.completed': z.object({
    turnId: LocalIdSchema,
    stopReason: z.enum(['end_turn', 'cancelled', 'max_tokens', 'refusal', 'error']),
    /** Gateway requests carry their own usage. Absent for older runners. */
    usageSource: z.enum(['driver', 'gateway']).optional(),
    usage: z
      .object({ inputTokens: z.int().min(0), outputTokens: z.int().min(0) })
      .nullable()
      .default(null),
  }),
  /**
   * Written by the runner when, in the `auto` approval mode, the agent's own
   * judgement (Claude Code's auto mode classifier) refused an action it
   * found dangerous, instead of asking. The action is the `tool.call` named
   * by `toolCallId`; `reason` is the agent's explanation, when it gives one.
   * The server records an audit event, logs it and notifies the session's
   * owner (coalesced). Only the agent's classifier refuses: the fixed rule
   * never does. Added with this release: an older client skips it.
   */
  'action.refused': z.object({
    turnId: LocalIdSchema,
    toolCallId: LocalIdSchema.nullable(),
    reason: z.string().max(MAX_ACTION_REFUSAL_REASON_LENGTH).nullable(),
  }),
  /** An error reported by the agent or the runner. `fatal` errors end the session. */
  'agent.error': z.object({
    turnId: LocalIdSchema.nullable(),
    message: z.string(),
    code: z.string().nullable().default(null),
    fatal: z.boolean(),
  }),
  /** Last event the runner writes for a session, after a `session.detach` command. */
  'session.detached': z.object({ reason: z.string() }),
  /**
   * Written by the server just before a terminal event when events the runner
   * still held may never arrive: a stop forced after the detach deadline, or a
   * crash. History before it may be incomplete; nothing is recovered.
   */
  'session.history_incomplete': z.object({
    reason: z.enum(['forced_stop', 'crash', 'runner_buffer_lost']),
    /** Highest seq the server had stored at that point. */
    lastStoredSeq: z.int().min(0),
    message: z.string(),
  }),
  'session.recovering': SessionRecoveringPayloadSchema,
  /** Written by the server after the sandbox was stopped on user request. Terminal. */
  'session.stopped': z.object({
    reason: z.enum(['user', 'deleted', 'shutdown', AGENT_ACCOUNT_REVOKED]),
  }),
  /** Written by the server when the sandbox died (exit, OOM kill, disappeared). Terminal. */
  'session.crashed': z.object({
    reason: z.enum(['container_exited', 'oom_killed', 'container_missing', 'volume_missing']),
    exitCode: z.int().nullable(),
    oomKilled: z.boolean(),
    message: z.string(),
  }),
  /** Written by the server when provisioning or the session's driver fails. Terminal. */
  'session.failed': z.object({
    reason: z.enum([
      'provision_failed',
      'runner_timeout',
      'protocol_error',
      'driver_failed',
      'workspace_unavailable',
    ]),
    message: z.string(),
  }),
} as const;

/** Every session event type. */
export type SessionEventType = keyof typeof EventPayloadSchemas;

/** All session event types, in declaration order. */
export const SESSION_EVENT_TYPES = Object.keys(EventPayloadSchemas) as SessionEventType[];

/**
 * Event types written by the server. All others are written by the runner.
 *
 * @remarks
 * The server writes only while no runner owns the session, which keeps a
 * single `seq` order without coordination (see
 * docs/decisions/2026-12-10-foundations.md, "Who writes a session's event log").
 */
export const SERVER_EVENT_TYPES = [
  'session.continued_from',
  'session.continued_in',
  'session.created',
  'session.restarted',
  'session.history_incomplete',
  'session.recovering',
  'session.stopped',
  'session.crashed',
  'session.failed',
] as const satisfies readonly SessionEventType[];

/** Event types that end a session's current sandbox run. */
export const TERMINAL_EVENT_TYPES = [
  'session.stopped',
  'session.crashed',
  'session.failed',
] as const satisfies readonly SessionEventType[];

/** Payload type of the event type `T`. */
export type EventPayload<T extends SessionEventType> = z.output<(typeof EventPayloadSchemas)[T]>;

/** Payload input type of the event type `T` (defaults not yet applied). */
export type EventPayloadInput<T extends SessionEventType> = z.input<
  (typeof EventPayloadSchemas)[T]
>;

/**
 * A session event body without sequence number, as produced by a driver or a
 * server component before it is numbered.
 */
export type EventBody = {
  [T in SessionEventType]: { type: T; payload: EventPayload<T> };
}[SessionEventType];

/**
 * Builds the zod schema of a stored event for one type.
 *
 * @param type - Event type.
 * @returns Schema of a numbered event of that type.
 */
function storedEventSchema<T extends SessionEventType>(type: T) {
  return z.object({
    seq: SeqSchema,
    type: z.literal(type),
    payload: EventPayloadSchemas[type],
    ts: TimestampSchema,
  });
}

/**
 * Schema of a numbered session event, as stored in `session_events`, sent by
 * the runner and streamed to clients.
 *
 * @remarks
 * `ts` is when the event happened (runner clock for runner events). It is
 * stored as `created_at`.
 */
export const SessionEventSchema = z.discriminatedUnion(
  'type',
  SESSION_EVENT_TYPES.map((type) => storedEventSchema(type)) as unknown as [
    ReturnType<typeof storedEventSchema<'session.created'>>,
    ...ReturnType<typeof storedEventSchema<SessionEventType>>[],
  ],
);

/** A numbered session event. */
export type SessionEvent = EventBody & { seq: number; ts: string };

/**
 * Parses and validates an unknown value as a session event.
 *
 * @param value - Decoded JSON.
 * @returns The validated event, with payload defaults applied.
 * @throws ZodError when the value is not a valid event.
 */
export function parseSessionEvent(value: unknown): SessionEvent {
  return SessionEventSchema.parse(value) as SessionEvent;
}

/**
 * Validates an event payload for a given type.
 *
 * @param type - Event type.
 * @param payload - Payload to validate.
 * @returns The payload with defaults applied.
 * @throws ZodError when the payload does not match the type.
 */
export function parseEventPayload<T extends SessionEventType>(
  type: T,
  payload: unknown,
): EventPayload<T> {
  return EventPayloadSchemas[type].parse(payload) as EventPayload<T>;
}

/**
 * Tells whether an event type may only be written by the server.
 *
 * @param type - Event type.
 * @returns True for server-written types.
 */
export function isServerEventType(type: SessionEventType): boolean {
  return (SERVER_EVENT_TYPES as readonly string[]).includes(type);
}

/**
 * Tells whether an event type ends a session.
 *
 * @param type - Event type.
 * @returns True for terminal types.
 */
export function isTerminalEventType(type: SessionEventType): boolean {
  return (TERMINAL_EVENT_TYPES as readonly string[]).includes(type);
}
