import { z } from 'zod';
import {
  AgentEffortSchema,
  AgentModelSchema,
  ApprovalModeSchema,
  MAX_AGENT_MODELS,
  ModelIdSchema,
} from './agent.js';
import { AttachmentListSchema } from './attachments.js';
import {
  AgentDriverIdSchema,
  IdSchema,
  LocalIdSchema,
  SeqSchema,
  TimestampSchema,
} from './common.js';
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
    /** Approval mode at creation; absent: `DEFAULT_APPROVAL_MODE`. */
    approvalMode: ApprovalModeSchema.optional(),
  }),
  /** Written by the runner once the workspace is prepared and the driver started. */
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
    text: z.string(),
    /** Files attached to the prompt; absent: none. */
    attachments: AttachmentListSchema.optional(),
  }),
  /**
   * Written by the runner when a queued prompt is dropped before its turn
   * started: on the user's request (`session.cancel_prompt`) or because the
   * session was detached with prompts still queued.
   */
  'prompt.cancelled': z.object({
    /** Command id of the prompt (as in its `user.message`). */
    commandId: IdSchema,
    reason: z.enum(['user', 'detached']),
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
  /** The agent asks the user for permission. The turn waits for `permission.resolved`. */
  'permission.requested': z.object({
    turnId: LocalIdSchema,
    requestId: LocalIdSchema,
    toolCallId: LocalIdSchema.nullable(),
    title: z.string(),
    description: z.string().nullable(),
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
    usage: z
      .object({ inputTokens: z.int().min(0), outputTokens: z.int().min(0) })
      .nullable()
      .default(null),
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
    reason: z.enum(['forced_stop', 'crash']),
    /** Highest seq the server had stored at that point. */
    lastStoredSeq: z.int().min(0),
    message: z.string(),
  }),
  /** Written by the server after the sandbox was stopped on user request. Terminal. */
  'session.stopped': z.object({ reason: z.enum(['user', 'deleted', 'shutdown']) }),
  /** Written by the server when the sandbox died (exit, OOM kill, disappeared). Terminal. */
  'session.crashed': z.object({
    reason: z.enum(['container_exited', 'oom_killed', 'container_missing']),
    exitCode: z.int().nullable(),
    oomKilled: z.boolean(),
    message: z.string(),
  }),
  /** Written by the server when the session could not start (provisioning failed). Terminal. */
  'session.failed': z.object({
    reason: z.enum(['provision_failed', 'runner_timeout', 'protocol_error']),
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
 * single `seq` order without coordination (see DECISIONS.md).
 */
export const SERVER_EVENT_TYPES = [
  'session.created',
  'session.history_incomplete',
  'session.stopped',
  'session.crashed',
  'session.failed',
] as const satisfies readonly SessionEventType[];

/** Event types after which nothing more is appended to a session. */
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
