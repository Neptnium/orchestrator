import { z } from 'zod';
import { AgentEffortSchema, ApprovalModeSchema, ModelIdSchema } from './agent.js';
import { AttachmentListSchema } from './attachments.js';
import {
  AgentDriverIdSchema,
  IdSchema,
  LocalIdSchema,
  MAX_PROMPT_LENGTH,
  PROTOCOL_VERSION,
  SeqSchema,
} from './common.js';
import { SessionEventSchema } from './events.js';
import { EventChunkMessageSchema } from './frames.js';
import { WorkspaceRequestMessageSchema, WorkspaceResponseMessageSchema } from './workspace.js';

/*
 * Runner ↔ server WebSocket messages and runner commands.
 * Every message is one JSON text frame with a `type` discriminator.
 *
 * Compatibility: commands are stored in `runner_commands` and resent, and the
 * runner and the server can run different versions. A field added to an
 * existing message is `.optional()` (absent means its documented default);
 * a new command kind is only sent to a runner that announced the matching
 * capability in `hello` (see {@link RUNNER_CAPABILITIES}).
 */

/**
 * Features a runner may announce in `hello.capabilities`.
 *
 * @remarks
 * The server sends a command kind, or a field, that an older runner would
 * not understand only to runners announcing its capability:
 * - `session.configure`: the `session.configure` command and the
 *   `session.configured` event; also the agent settings of `session.attach`.
 * - `session.cancel_prompt`: the `session.cancel_prompt` command and the
 *   `prompt.cancelled` event.
 * - `prompt.attachments`: `attachments` on `session.prompt`; the runner
 *   downloads their bytes ({@link runnerAttachmentPath}) and checks them
 *   ({@link checkAttachmentDownload}) before the prompt's turn.
 * - `approval_modes`: the runner applies {@link decideApproval} with the
 *   session's approval mode.
 * - `agent.models`: the runner emits `agent.models`.
 * - `plan.updated`: the runner emits `plan.updated`.
 * - `tool.updated`: the runner emits `tool.updated` and fills the detail
 *   fields of `tool.call` and `tool.result` (`command`, `description`,
 *   `paths`, `exitCode`, `files`) when its driver knows them.
 * - `tasks`: the runner emits `task.started`, `task.updated` and
 *   `task.ended`, and handles the `session.stop_task` command.
 * - `files.changed`: the runner emits `files.changed` at the end of turns.
 * - `usage.updated`: the runner emits `usage.updated` when its driver
 *   reports usage.
 * - `workspace.rpc`: the runner answers `workspace.request` messages.
 *
 * Capabilities are plain strings on the wire, so a newer runner's unknown
 * ones are ignored, not refused.
 */
export const RUNNER_CAPABILITIES = [
  'session.configure',
  'session.cancel_prompt',
  'prompt.attachments',
  'approval_modes',
  'agent.models',
  'plan.updated',
  'tool.updated',
  'tasks',
  'files.changed',
  'usage.updated',
  'workspace.rpc',
] as const;

/** A capability a runner may announce, see {@link RUNNER_CAPABILITIES}. */
export type RunnerCapability = (typeof RUNNER_CAPABILITIES)[number];

/** Fields shared by every runner command. */
const commandBase = {
  /** Unique id; the runner acks it and ignores it if seen again. */
  commandId: IdSchema,
  /** Session the command targets. */
  sessionId: IdSchema,
};

/**
 * Schema of a command sent by the server to a runner.
 *
 * @remarks
 * Commands are persisted in `runner_commands` and resent on every connection
 * until acked, so a runner must treat them idempotently by `commandId`.
 */
export const RunnerCommandSchema = z.discriminatedUnion('kind', [
  z.object({
    ...commandBase,
    kind: z.literal('session.attach'),
    name: z.string(),
    driver: AgentDriverIdSchema,
    repoUrl: z.string().nullable(),
    /** First seq the runner must use for this session (the server wrote the ones before). */
    nextSeq: SeqSchema,
    /** Model to start with; `null` or absent: the driver's default. */
    model: ModelIdSchema.nullable().optional(),
    /** Effort to start with; `null` or absent: the default. */
    effort: AgentEffortSchema.nullable().optional(),
    /** Approval mode to start with; absent: `DEFAULT_APPROVAL_MODE`. */
    approvalMode: ApprovalModeSchema.optional(),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.prompt'),
    text: z.string().min(1).max(MAX_PROMPT_LENGTH),
    /** Files attached to the prompt, copied into `user.message`; absent: none. */
    attachments: AttachmentListSchema.optional(),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.permission'),
    requestId: z.string().min(1),
    decision: z.enum(['allow', 'deny']),
    optionId: z.string().nullable(),
  }),
  /** Cancels the running turn only; queued prompts stay queued and the next one starts. */
  z.object({ ...commandBase, kind: z.literal('session.cancel') }),
  /**
   * Drops a queued prompt before its turn starts (`prompt.cancelled`). A
   * prompt whose turn already started, or unknown, is rejected.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.cancel_prompt'),
    /** Command id of the `session.prompt` to drop. */
    promptCommandId: IdSchema,
  }),
  /**
   * Changes the agent settings of a running session. Absent fields keep
   * their value; `null` resets model or effort to the default. Answered by
   * `session.configured`.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.configure'),
    model: ModelIdSchema.nullable().optional(),
    effort: AgentEffortSchema.nullable().optional(),
    approvalMode: ApprovalModeSchema.optional(),
  }),
  z.object({ ...commandBase, kind: z.literal('session.detach'), reason: z.string() }),
  /**
   * Stops a running background task. The runner answers with `task.ended`
   * (status `stopped`, naming this command). A task that is unknown, already
   * ended or cannot be stopped is rejected. Sent only to runners announcing
   * `tasks`.
   */
  z.object({
    ...commandBase,
    kind: z.literal('session.stop_task'),
    /** Id of the task, as in its `task.started`. */
    taskId: LocalIdSchema,
  }),
]);

/** A command sent by the server to a runner. */
export type RunnerCommand = z.infer<typeof RunnerCommandSchema>;

/** Kind of a runner command. */
export type RunnerCommandKind = RunnerCommand['kind'];

/** Schema of a message sent by a runner to the server. */
export const RunnerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    protocolVersion: z.int(),
    sandboxId: IdSchema,
    runnerVersion: z.string(),
    /** Highest seq the runner holds for each session it knows. */
    sessions: z.array(z.object({ sessionId: IdSchema, lastSeq: z.int().min(0) })),
    /** Features this runner supports, see `RUNNER_CAPABILITIES`; absent: none. */
    capabilities: z.array(z.string().min(1).max(100)).max(100).optional(),
  }),
  z.object({
    type: z.literal('events'),
    sessionId: IdSchema,
    /** Consecutive events in increasing seq order. */
    events: z.array(SessionEventSchema).min(1).max(500),
  }),
  EventChunkMessageSchema,
  z.object({ type: z.literal('command.ack'), commandId: IdSchema }),
  z.object({
    type: z.literal('command.reject'),
    commandId: IdSchema,
    message: z.string(),
  }),
  WorkspaceResponseMessageSchema,
]);

/** A message sent by a runner to the server. */
export type RunnerMessage = z.infer<typeof RunnerMessageSchema>;

/** Schema of a message sent by the server to a runner. */
export const ServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('welcome'),
    protocolVersion: z.int(),
    sandboxId: IdSchema,
    /** Highest seq stored by the server for each session attached to this sandbox. */
    acked: z.array(z.object({ sessionId: IdSchema, lastSeq: z.int().min(0) })),
    /** Sessions the runner must forget (terminal on the server side). */
    closed: z.array(IdSchema),
  }),
  z.object({
    type: z.literal('ack'),
    sessionId: IdSchema,
    /** Every event of the session with `seq <= upToSeq` is stored. */
    upToSeq: z.int().min(0),
  }),
  z.object({ type: z.literal('command'), command: RunnerCommandSchema }),
  z.object({
    type: z.literal('session.closed'),
    sessionId: IdSchema,
    /** Why the server no longer accepts events for this session. */
    reason: z.string(),
  }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  WorkspaceRequestMessageSchema,
]);

/** A message sent by the server to a runner. */
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

/**
 * Decodes and validates a runner → server frame.
 *
 * @param raw - Text frame received on the WebSocket.
 * @returns The validated message.
 * @throws SyntaxError when the frame is not JSON; ZodError when it is not a valid message.
 */
export function parseRunnerMessage(raw: string): RunnerMessage {
  return RunnerMessageSchema.parse(JSON.parse(raw));
}

/**
 * Decodes and validates a server → runner frame.
 *
 * @param raw - Text frame received on the WebSocket.
 * @returns The validated message.
 * @throws SyntaxError when the frame is not JSON; ZodError when it is not a valid message.
 */
export function parseServerMessage(raw: string): ServerMessage {
  return ServerMessageSchema.parse(JSON.parse(raw));
}

/**
 * Tells whether a peer's protocol version can talk to this build.
 *
 * @param version - Version announced by the peer.
 * @returns True when compatible.
 */
export function isCompatibleProtocol(version: number): boolean {
  return version === PROTOCOL_VERSION;
}
