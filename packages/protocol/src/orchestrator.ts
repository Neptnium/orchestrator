import { z } from 'zod';
import {
  AgentEffortSchema,
  type ApprovalMode,
  ApprovalModeSchema,
  approvalModeRank,
  LEGACY_APPROVAL_MODE,
  ModelIdSchema,
  AgentOptionsSchema,
} from './agent.js';
import { type SessionSummary, SessionSummarySchema, SessionTitleSchema } from './api.js';
import { type ApprovalOutcome, decideApproval } from './approval.js';
import {
  BOARD_STATE_INFO,
  type BoardStateInfo,
  deriveBoardPlacement,
  SessionPullRequestSchema,
} from './board.js';
import {
  AgentDriverIdSchema,
  IdSchema,
  MAX_PROMPT_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  SeqSchema,
  TimestampSchema,
} from './common.js';
import type { EventPayload, SessionEvent } from './events.js';
import type { PermissionOption } from './permission.js';
import type { SecretRedactor } from './redaction.js';
import { SessionActivitySchema, sessionDisplayTitle, type SessionRole } from './session-meta.js';
import { WorkerReportSchema } from './worker-reports.js';
import { isTerminalSessionStatus, type SessionStatus, SessionStatusSchema } from './status.js';

/*
 * The orchestrator agent: the session with the `orchestrator` role of a
 * project, whose agent creates worker sessions and talks to them.
 *
 * Its tools run in the sandbox, next to the agent (an MCP server the runner
 * starts), and ask the server over the runner WebSocket: one
 * `orchestrator.request` per tool call, answered by one
 * `orchestrator.response`. Requests are not events and are never stored as
 * commands. The server authorizes each one from its own rows
 * ({@link decideOrchestratorTool}); nothing a runner says is trusted.
 *
 * What the timeline shows comes from events the owning runner writes:
 * `worker.spawned` in the orchestrator's log ({@link spawnGroups}), and
 * `user.message` with a source in the worker's log (`orchestrator`) and in
 * the orchestrator's (`worker_waiting`); see `automation.ts`.
 *
 * See docs/protocol.md, "Orchestrator agent".
 */

/**
 * The tools of an orchestrator's agent, and the `op` of their requests.
 *
 * @remarks
 * - `list_workers`: the project's worker sessions, with activity, branch and
 *   pull request state.
 * - `create_worker`: starts a worker session on its own branch with a first
 *   prompt.
 * - `message_worker`: sends a worker a prompt, marked as the orchestrator's.
 * - `stop_worker`: stops a worker session, as the user's "Stop" does.
 * - `read_worker_output`: the end of a worker's conversation, as text.
 *
 * Suggested tool names for the agent: the same words.
 */
export const ORCHESTRATOR_TOOL_OPS = [
  'list_workers',
  'create_worker',
  'message_worker',
  'stop_worker',
  'read_worker_output',
] as const;

/** A tool of an orchestrator's agent, see {@link ORCHESTRATOR_TOOL_OPS}. */
export type OrchestratorToolOp = (typeof ORCHESTRATOR_TOOL_OPS)[number];

/**
 * The tools that change something. Their requests are idempotent by
 * `requestId` ({@link ORCHESTRATOR_REQUEST_REPLAY_MS}), and a session that is
 * stopping may no longer make them ({@link decideOrchestratorTool}).
 */
export const ORCHESTRATOR_MUTATING_TOOL_OPS = [
  'create_worker',
  'message_worker',
  'stop_worker',
] as const satisfies readonly OrchestratorToolOp[];

/**
 * Tells whether a tool changes something.
 *
 * @param op - The tool.
 * @returns True for the tools of {@link ORCHESTRATOR_MUTATING_TOOL_OPS}.
 */
export function isMutatingOrchestratorTool(op: OrchestratorToolOp): boolean {
  return (ORCHESTRATOR_MUTATING_TOOL_OPS as readonly string[]).includes(op);
}

/**
 * Most workers an orchestrator session has alive at once, among those it
 * created. One more `create_worker` fails with `limit_reached`.
 *
 * @remarks
 * Alive: not stopped, crashed or failed. Every worker is a sandbox, so this
 * bounds what one agent can start. A server may enforce a lower number.
 */
export const MAX_ORCHESTRATOR_LIVE_WORKERS = 16;

/**
 * Longest text an orchestrator sends a worker, in characters: the first
 * prompt of `create_worker` and the text of `message_worker`. The same as
 * a prompt of the user.
 */
export const MAX_ORCHESTRATOR_MESSAGE_LENGTH = MAX_PROMPT_LENGTH;

/** Most workers one `list_workers` answer lists; `truncated` says there are more. */
export const MAX_ORCHESTRATOR_WORKERS_LISTED = 200;

/** Most characters of worker output one `read_worker_output` answer carries. */
export const MAX_ORCHESTRATOR_OUTPUT_CHARS = 50_000;

/** Characters of worker output a tool asks for when its agent names no size. */
export const DEFAULT_ORCHESTRATOR_OUTPUT_CHARS = 12_000;

/** Most entries one `read_worker_output` answer carries. */
export const MAX_ORCHESTRATOR_OUTPUT_ENTRIES = 200;

/** Longest text of one output entry, in characters; a longer one keeps its end. */
export const MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS = 8_000;

/**
 * Most of a worker's latest events the server folds for one
 * `read_worker_output`: the answer is about what the worker did last.
 */
export const MAX_ORCHESTRATOR_OUTPUT_EVENTS = 2_000;

/**
 * How long a runner waits for an `orchestrator.response`, in milliseconds.
 * The tool then fails with `timeout`; the runner may ask again with the same
 * `requestId`.
 */
export const ORCHESTRATOR_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Most orchestrator requests the server handles at once for one runner
 * connection. One more fails at once with `busy`.
 */
export const MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT = 8;

/**
 * How long, at least, the server remembers the outcome of a request that
 * changes something, in milliseconds (10 minutes).
 *
 * @remarks
 * A request is lost with its connection, and its answer can be lost after
 * the server acted. So `create_worker`, `message_worker` and `stop_worker`
 * are idempotent by `requestId`: the same id from the same session, within
 * this time, has the effect of the first request once and gets its answer
 * again. A runner that got no answer repeats the request with the same id,
 * and never creates a second worker for one tool call.
 *
 * The server looks for a stored outcome first and answers it as it is,
 * before {@link decideOrchestratorTool}: replaying an answer changes nothing,
 * so it is given also to a session that has started to stop since.
 */
export const ORCHESTRATOR_REQUEST_REPLAY_MS = 10 * 60_000;

/** Schema of a text an orchestrator sends a worker. */
export const OrchestratorMessageTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ORCHESTRATOR_MESSAGE_LENGTH);

/**
 * Schema of a worker session as an orchestrator's tools see it.
 *
 * @remarks
 * A subset of `SessionSummary`: what an agent needs to follow its workers,
 * and nothing about the sandbox, the repository's address or the owner.
 * `pullRequest.url` is a link for the agent to quote, not a credential.
 */
export const OrchestratorWorkerSchema = z.object({
  /** The worker session; `message_worker`, `stop_worker` and `read_worker_output` name it. */
  sessionId: IdSchema,
  /** Short name, the source of the branch's slug. */
  name: z.string(),
  /** Title lists show (the session's title, or its name). */
  title: z.string(),
  driver: AgentDriverIdSchema,
  /** Model; null: the driver's default. */
  model: z.string().nullable(),
  /** Effort; null: the default. */
  effort: AgentEffortSchema.nullable(),
  approvalMode: ApprovalModeSchema,
  status: SessionStatusSchema,
  /** `needs_input`: it waits for the user; `idle`: it waits for a prompt. */
  activity: SessionActivitySchema,
  /** Latest coordination report, when available. */
  latestWorkerReport: WorkerReportSchema.optional(),
  /** The worker's branch, or null when it has none. */
  branch: z.string().nullable(),
  /** The worker's pull request with its checks, review and merge state, or null. */
  pullRequest: SessionPullRequestSchema.nullable(),
  /** True when the asking orchestrator session created this worker. */
  spawnedByCaller: z.boolean(),
  /** True when the session is archived (listed only on request). */
  archived: z.boolean(),
  createdAt: TimestampSchema,
  /** Time of the worker's last event or status change, or null. */
  lastActivityAt: TimestampSchema.nullable(),
});

/** A worker session as an orchestrator's tools see it. */
export type OrchestratorWorker = z.infer<typeof OrchestratorWorkerSchema>;

/**
 * Reduces a session to what an orchestrator's tools see of it.
 *
 * @param session - A worker session.
 * @param callerSessionId - The orchestrator session that asks.
 * @returns The worker, with `spawnedByCaller` true when its parent is the caller.
 */
export function toOrchestratorWorker(
  session: SessionSummary,
  callerSessionId: string,
): OrchestratorWorker {
  return {
    sessionId: session.id,
    name: session.name,
    title: sessionDisplayTitle(session),
    driver: session.driver,
    model: session.model,
    effort: session.effort,
    approvalMode: session.approvalMode,
    status: session.status,
    activity: session.activity,
    branch: session.branch,
    pullRequest: session.pullRequest,
    spawnedByCaller: session.parentSessionId === callerSessionId,
    archived: session.archivedAt !== null,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    ...(session.latestWorkerReport === undefined
      ? {}
      : { latestWorkerReport: session.latestWorkerReport }),
  };
}

/**
 * Schema of an orchestrator tool request, the `request` of an
 * `orchestrator.request` runner message.
 *
 * @remarks
 * No request names a project, an owner or a role: the server takes them
 * from the row of the session that asks. `create_worker` leaves to the
 * server what a `null` says: `name` (derived from the title); `driver`,
 * `model` and `effort`, which a null leaves to the project's worker agent
 * (`settings.agents.worker`) by `resolveSessionAgent`, as for any new
 * worker (a null is "not chosen" here, not "the driver's default"); and
 * `approvalMode` (the orchestrator session's own). A worker never gets a
 * more permissive approval mode than the orchestrator session has when it
 * asks ({@link capWorkerApprovalMode}).
 */
export const OrchestratorToolRequestSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('list_workers'),
    /** Also list archived workers. */
    includeArchived: z.boolean(),
  }),
  z.object({
    op: z.literal('create_worker'),
    /** Title lists show. */
    title: SessionTitleSchema,
    /** Short name the branch's slug comes from (`sessionSlug`); null: from the title. */
    name: z.string().trim().min(1).max(MAX_SESSION_NAME_LENGTH).nullable(),
    /** The worker's first prompt: its task. */
    prompt: OrchestratorMessageTextSchema,
    driver: AgentDriverIdSchema.nullable(),
    model: ModelIdSchema.nullable(),
    effort: AgentEffortSchema.nullable(),
    approvalMode: ApprovalModeSchema.nullable(),
  }),
  z.object({
    op: z.literal('message_worker'),
    workerSessionId: IdSchema,
    text: OrchestratorMessageTextSchema,
  }),
  z.object({ op: z.literal('stop_worker'), workerSessionId: IdSchema }),
  z.object({
    op: z.literal('read_worker_output'),
    workerSessionId: IdSchema,
    /** Most characters of output to return. */
    maxChars: z.int().min(1).max(MAX_ORCHESTRATOR_OUTPUT_CHARS),
  }),
]);

/** An orchestrator tool request. */
export type OrchestratorToolRequest = z.infer<typeof OrchestratorToolRequestSchema>;

/**
 * What an entry of a worker's output is.
 *
 * @remarks
 * `user_prompt`: a prompt the user typed. `orchestrator_prompt`: one an
 * orchestrator sent. `automatic_prompt`: one the server sent by itself (an
 * automatic fix, review comments). `assistant`: the agent's text. `tool`:
 * the title of a tool call, followed by ` (failed)` when it failed.
 * `permission`: the title of a permission request that still waits for the
 * user. `error`: the message of an `agent.error`.
 */
export const ORCHESTRATOR_OUTPUT_KINDS = [
  'user_prompt',
  'orchestrator_prompt',
  'automatic_prompt',
  'assistant',
  'tool',
  'permission',
  'error',
] as const;

/** Schema of an output entry kind. */
export const OrchestratorOutputKindSchema = z.enum(ORCHESTRATOR_OUTPUT_KINDS);

/** Kind of an output entry, see {@link ORCHESTRATOR_OUTPUT_KINDS}. */
export type OrchestratorOutputKind = z.infer<typeof OrchestratorOutputKindSchema>;

/** Schema of one entry of a worker's output. */
export const OrchestratorOutputEntrySchema = z.object({
  /** Seq of the worker's event the entry starts at. */
  seq: SeqSchema,
  /** When that event happened. */
  ts: TimestampSchema,
  kind: OrchestratorOutputKindSchema,
  /** The text; its end when `truncated`. */
  text: z.string().max(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS),
  /** True when the start of the text was left out. */
  truncated: z.boolean(),
});

/** One entry of a worker's output. */
export type OrchestratorOutputEntry = z.infer<typeof OrchestratorOutputEntrySchema>;

/**
 * Schema of a successful orchestrator tool response: the body of the
 * request's `op`.
 *
 * @remarks
 * `list_workers` lists the project's worker sessions of the orchestrator's
 * owner, newest first. Every answer about one worker carries its state
 * after the request: `create_worker` the new worker with its first prompt
 * queued, `message_worker` the worker and the queued prompt command ID,
 * `stop_worker` the
 * worker (`stopping`, or already ended: stopping twice is not an error),
 * `read_worker_output` the worker and its output, oldest entry first
 * ({@link recentWorkerOutput}); `truncated` says older output was left out,
 * `textOmitted` that the agent's own text was.
 */
export const OrchestratorToolResponseSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('list_workers'),
    workers: z.array(OrchestratorWorkerSchema).max(MAX_ORCHESTRATOR_WORKERS_LISTED),
    /** True when the project has more workers than were listed. */
    truncated: z.boolean(),
  }),
  z.object({ op: z.literal('create_worker'), worker: OrchestratorWorkerSchema }),
  z.object({
    op: z.literal('message_worker'),
    worker: OrchestratorWorkerSchema,
    /** The `session.prompt` command queued for the worker. */
    commandId: IdSchema,
  }),
  z.object({ op: z.literal('stop_worker'), worker: OrchestratorWorkerSchema }),
  z.object({
    op: z.literal('read_worker_output'),
    worker: OrchestratorWorkerSchema,
    entries: z.array(OrchestratorOutputEntrySchema).max(MAX_ORCHESTRATOR_OUTPUT_ENTRIES),
    truncated: z.boolean(),
    /**
     * True when the agent's own text was left out, because the worker's
     * runner did not announce `redaction.stream`.
     */
    textOmitted: z.boolean(),
  }),
]);

/** A successful orchestrator tool response. */
export type OrchestratorToolResponse = z.infer<typeof OrchestratorToolResponseSchema>;

/**
 * Error codes of the orchestrator tools.
 *
 * @remarks
 * Answered by the server:
 * - `forbidden`: the asking session is not an orchestrator, or belongs to
 *   no project.
 * - `not_found`: the session named is not a worker of the orchestrator's
 *   project and owner. One code whatever the reason (unknown, another
 *   project, another user, an orchestrator or a reviewer), so an agent
 *   learns nothing about what it may not see.
 * - `session_closed`: the asking session ended, or it is stopping and the
 *   request would change something.
 * - `worker_closed`: the worker is stopping or ended; it takes no message.
 * - `limit_reached`: a live-worker limit, server sandbox limit, usage budget
 *   or session or sandbox quota was reached. The message identifies the limit.
 * - `driver_unavailable`: the server cannot start a session with the driver
 *   asked for.
 * - `unsupported`: the server cannot confirm that the selected worker
 *   runner supports `orchestrator.prompts` before provisioning, or the
 *   connected worker runner did not announce it for `message_worker`.
 * - `invalid_request`: the request cannot be served as asked.
 * - `busy`: already {@link MAX_ORCHESTRATOR_REQUESTS_IN_FLIGHT} requests
 *   in progress for this connection.
 * - `internal`: anything else.
 *
 * Produced by the runner for its tool, never sent: `server_unavailable` (no
 * connection to the server) and `timeout` (no answer within
 * {@link ORCHESTRATOR_REQUEST_TIMEOUT_MS}).
 */
export const ORCHESTRATOR_ERROR_CODES = [
  'forbidden',
  'not_found',
  'session_closed',
  'worker_closed',
  'limit_reached',
  'driver_unavailable',
  'unsupported',
  'invalid_request',
  'busy',
  'internal',
  'server_unavailable',
  'timeout',
] as const;

/** Schema of an orchestrator tool error code. */
export const OrchestratorErrorCodeSchema = z.enum(ORCHESTRATOR_ERROR_CODES);

/** An orchestrator tool error code, see {@link ORCHESTRATOR_ERROR_CODES}. */
export type OrchestratorErrorCode = z.infer<typeof OrchestratorErrorCodeSchema>;

/** Longest error message of an orchestrator response, in characters. */
export const MAX_ORCHESTRATOR_ERROR_MESSAGE_LENGTH = 1000;

/** Schema of an orchestrator tool error: a code, and a message the agent reads. */
export const OrchestratorErrorSchema = z.object({
  code: OrchestratorErrorCodeSchema,
  message: z.string().max(MAX_ORCHESTRATOR_ERROR_MESSAGE_LENGTH),
});

/** An orchestrator tool error. */
export type OrchestratorError = z.infer<typeof OrchestratorErrorSchema>;

/** Schema of the `result` of an `orchestrator.response`: the response, or an error. */
export const OrchestratorToolResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), response: OrchestratorToolResponseSchema }),
  z.object({ status: z.literal('error'), error: OrchestratorErrorSchema }),
]);

/** Result of an orchestrator tool request. */
export type OrchestratorToolResult = z.infer<typeof OrchestratorToolResultSchema>;

/**
 * Schema of the runner → server `orchestrator.request` message.
 *
 * @remarks
 * Sent only for a session the server attached with the `orchestrator` role
 * (`session.attach.role`), by a runner that announced `orchestrator.tools`:
 * a server that sets that role knows this message. Not an event and not a
 * stored command. `requestId` is a UUID the runner chooses, one per tool
 * call; the answer echoes it, and it makes the request idempotent
 * ({@link ORCHESTRATOR_REQUEST_REPLAY_MS}).
 */
export const OrchestratorRequestMessageSchema = z.object({
  type: z.literal('orchestrator.request'),
  requestId: IdSchema,
  /** The orchestrator session whose agent asks. */
  sessionId: IdSchema,
  request: OrchestratorToolRequestSchema,
});

/** An `orchestrator.request` message. */
export type OrchestratorRequestMessage = z.infer<typeof OrchestratorRequestMessageSchema>;

/**
 * Schema of the server → runner `orchestrator.response` message.
 *
 * @remarks
 * Exactly one per request, on the connection the request arrived on. A
 * runner ignores a response whose `requestId` it no longer waits for, and
 * treats one whose `op` differs from the request's as `internal`.
 */
export const OrchestratorResponseMessageSchema = z.object({
  type: z.literal('orchestrator.response'),
  requestId: IdSchema,
  sessionId: IdSchema,
  result: OrchestratorToolResultSchema,
});

/** An `orchestrator.response` message. */
export type OrchestratorResponseMessage = z.infer<typeof OrchestratorResponseMessageSchema>;

/** What the server knows of the session that makes an orchestrator request. */
export interface OrchestratorCallerInput {
  /** Session status. */
  status: SessionStatus;
  /** Session role. */
  role: SessionRole;
  /** The session's project, or null. */
  projectId: string | null;
  /** The user who owns the session. */
  ownerId: string;
  /** How many workers this session created that have not ended. */
  liveWorkers: number;
}

/** What the server knows of the session a request names. */
export interface OrchestratorTargetInput {
  /** Session status. */
  status: SessionStatus;
  /** Session role. */
  role: SessionRole;
  /** The session's project, or null. */
  projectId: string | null;
  /** The user who owns the session. */
  ownerId: string;
}

/** Outcome of {@link decideOrchestratorTool}: go on, or the error to answer. */
export type OrchestratorToolDecision =
  | {
      /** The request may be served. */
      allowed: true;
    }
  | {
      /** The request is refused. */
      allowed: false;
      /** Error to answer. */
      code: OrchestratorErrorCode;
    };

/**
 * Requires positive evidence that a worker runner can accept an orchestrator prompt.
 *
 * @remarks
 * For `create_worker`, check the server-selected runner's known capabilities
 * before creating a worker, queuing the first prompt or provisioning its
 * sandbox. Check the actual runner announcement again before dispatch. If
 * the first prompt is rejected, the server records a failed worker start,
 * releases the slot and queues a failed-worker notice to the eligible parent.
 *
 * @param capabilities - Trusted capabilities of the selected runner before
 *   launch, or the connected runner's announcement before dispatch. Missing
 *   capability information supplies no evidence.
 * @returns Permission to send the prompt, or an `unsupported` refusal.
 */
export function decideWorkerPromptSupport(
  capabilities: readonly string[] | undefined,
): OrchestratorToolDecision {
  return capabilities?.includes('orchestrator.prompts')
    ? { allowed: true }
    : { allowed: false, code: 'unsupported' };
}

/**
 * Decides whether an orchestrator tool request may be served. The server
 * applies it to its own rows, after it checked that the asking session is
 * attached to the sandbox of the runner connection.
 *
 * @remarks
 * What makes the tools safe by construction:
 * 1. a session that ended gets nothing, and one that is stopping can only
 *    read (`session_closed`): once the user asked to stop it, its agent
 *    creates, messages and stops no worker, although its runner stays
 *    attached until it detaches;
 * 2. only a session with the `orchestrator` role, in a project, may ask
 *    (`forbidden`): a worker or a reviewer that sends the message gets no
 *    tool, whatever its runner claims;
 * 3. a request reaches only a session that is a worker, of the same project
 *    and of the same owner (`not_found` otherwise, with no detail): never
 *    another project, another user, an orchestrator or a reviewer, and so
 *    never the asking session itself;
 * 4. a worker that is stopping or ended takes no message (`worker_closed`);
 *    stopping it again or reading its output stays allowed;
 * 5. no more than `maxLiveWorkers` workers alive per orchestrator session,
 *    and never more than {@link MAX_ORCHESTRATOR_LIVE_WORKERS}
 *    (`limit_reached`). A limit or a count that is not a number refuses: a
 *    misread setting must not mean "no limit".
 *
 * Nothing here, and no request, touches a project or its settings, another
 * session's permission requests, a pull request, an archive or a deletion:
 * an orchestrator has no tool for them.
 *
 * This decides new requests. A request whose outcome the server has stored
 * (the same session and `requestId`) is answered from that outcome first,
 * see {@link ORCHESTRATOR_REQUEST_REPLAY_MS}.
 *
 * @param caller - The session that asks.
 * @param op - The tool.
 * @param target - The session the request names (`workerSessionId`); null
 *   when the request names none or when no such session exists.
 * @param maxLiveWorkers - Most workers alive the server allows the caller;
 *   a number above {@link MAX_ORCHESTRATOR_LIVE_WORKERS} counts as that one.
 * @returns The decision.
 */
export function decideOrchestratorTool(
  caller: OrchestratorCallerInput,
  op: OrchestratorToolOp,
  target: OrchestratorTargetInput | null,
  maxLiveWorkers = MAX_ORCHESTRATOR_LIVE_WORKERS,
): OrchestratorToolDecision {
  if (isTerminalSessionStatus(caller.status)) return { allowed: false, code: 'session_closed' };
  if (caller.status === 'stopping' && isMutatingOrchestratorTool(op)) {
    return { allowed: false, code: 'session_closed' };
  }
  if (caller.role !== 'orchestrator' || caller.projectId === null) {
    return { allowed: false, code: 'forbidden' };
  }
  if (op === 'list_workers') return { allowed: true };
  if (op === 'create_worker') {
    // Written so that a count or a limit that is not a number refuses.
    const limit = Math.min(maxLiveWorkers, MAX_ORCHESTRATOR_LIVE_WORKERS);
    return caller.liveWorkers < limit
      ? { allowed: true }
      : { allowed: false, code: 'limit_reached' };
  }
  if (
    target === null ||
    target.role !== 'worker' ||
    target.projectId !== caller.projectId ||
    target.ownerId !== caller.ownerId
  ) {
    return { allowed: false, code: 'not_found' };
  }
  if (
    op === 'message_worker' &&
    (target.status === 'stopping' || isTerminalSessionStatus(target.status))
  ) {
    return { allowed: false, code: 'worker_closed' };
  }
  return { allowed: true };
}

/**
 * The most cautious approval mode in which each tool runs without asking the
 * user.
 *
 * @remarks
 * Reading never asks. Creating a worker and writing to one are what an
 * orchestrator is for: `auto` runs them, `approve_for_me` asks first.
 * Stopping a worker discards what it was doing: only `auto_approve` runs it
 * without asking.
 */
export const ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE: Readonly<
  Record<OrchestratorToolOp, ApprovalMode>
> = {
  list_workers: 'approve_for_me',
  read_worker_output: 'approve_for_me',
  create_worker: 'auto',
  message_worker: 'auto',
  stop_worker: 'auto_approve',
};

/**
 * Decides whether a permission request about an orchestrator tool call is
 * asked to the user or allowed by the session's approval mode.
 *
 * @remarks
 * Replaces `decideApproval` for these calls: their tool kind (`other`, as
 * an agent reports a tool it does not know) would make every mode but
 * `auto_approve` ask before each worker. The tool decides instead
 * ({@link ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE}). An allowed request is
 * resolved like any other the mode allows: with its one-time option only,
 * and asked when it has none.
 *
 * @param mode - The orchestrator session's approval mode.
 * @param op - The tool the request is about.
 * @param options - The request's options.
 * @returns `ask`, or `allow` with the authoritative choice.
 */
export function decideOrchestratorToolApproval(
  mode: ApprovalMode,
  op: OrchestratorToolOp,
  options: readonly Pick<PermissionOption, 'optionId' | 'kind'>[],
): ApprovalOutcome {
  if (approvalModeRank(mode) < approvalModeRank(ORCHESTRATOR_TOOL_MIN_APPROVAL_MODE[op])) {
    return { action: 'ask' };
  }
  return decideApproval('auto_approve', { toolKind: null, options });
}

/**
 * Returns the approval mode a worker created by an orchestrator starts with.
 *
 * @remarks
 * Never more permissive than the orchestrator session's own mode at that
 * moment: an agent must not hand a worker a freedom the user did not give
 * the agent itself. Without a request the server does not call this: the
 * worker gets the mode of a new session that chose none, capped by the
 * orchestrator's (`newSessionApprovalMode`); a null here still answers the
 * orchestrator's mode.
 *
 * @param requested - Mode the tool asked for, or null.
 * @param orchestratorMode - The orchestrator session's approval mode.
 * @returns The mode the server gives the worker.
 */
export function capWorkerApprovalMode(
  requested: ApprovalMode | null,
  orchestratorMode: ApprovalMode,
): ApprovalMode {
  if (requested === null) return orchestratorMode;
  return approvalModeRank(requested) <= approvalModeRank(orchestratorMode)
    ? requested
    : orchestratorMode;
}

/**
 * Cuts a string to its last `max` UTF-16 code units without leaving half of
 * a surrogate pair at the start.
 *
 * @param text - The string.
 * @param max - Largest length allowed.
 * @returns The string, or its end when longer than `max`.
 */
function cutToTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = text.length - max;
  const first = text.charCodeAt(start);
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

/** The output of a worker, from {@link recentWorkerOutput}. */
export interface WorkerOutputView {
  /** The newest entries that fit, oldest first. */
  entries: OrchestratorOutputEntry[];
  /**
   * True when the entries are not all of the worker's output: older ones did
   * not fit, or events were missing from what the fold was given.
   */
  truncated: boolean;
  /**
   * True when the agent's text was left out because the worker's runner
   * does not redact it as a stream (`WorkerOutputOptions.streamRedacted`).
   */
  textOmitted: boolean;
}

/** What {@link recentWorkerOutput} needs besides the events. */
export interface WorkerOutputOptions {
  /**
   * The caller's secret registry: the server's. Required, so that no caller
   * returns output it did not redact.
   */
  redactor: Pick<SecretRedactor, 'redact' | 'redactPartialHead' | 'redactPartialTail'>;
  /**
   * Whether the agent's text in the events was redacted as a stream: true
   * only when the server knows that every event it passes was written by a
   * runner that announced `redaction.stream`. When in doubt, false: the
   * agent's text is then left out.
   */
  streamRedacted: boolean;
  /** Most characters to return in total; `DEFAULT_ORCHESTRATOR_OUTPUT_CHARS` when absent. */
  maxChars?: number;
}

/**
 * Folds a worker's events into the end of its conversation, as the
 * `read_worker_output` tool returns it.
 *
 * @remarks
 * One entry per prompt, per run of the agent's text (consecutive chunks of
 * one message), per tool call (its latest title), per permission request
 * that still waits, and per error. Reasoning, tool inputs and tool outputs
 * are left out: they are long, and the orchestrator can ask the worker.
 * A permission request leaves the output when it is resolved, or when its
 * turn or the session ends.
 *
 * The newest entries are kept, within `maxChars` in total,
 * {@link MAX_ORCHESTRATOR_OUTPUT_ENTRIES} entries and
 * {@link MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS} per entry; a text that is too
 * long keeps its end, where a conclusion or a question usually is.
 *
 * `events` are consecutive events of the worker: its whole log, or the end
 * of it. A log's `seq` starts at 1 and has no gaps, so the fold sees by
 * itself when events are missing, before the first one it was given or
 * between two, and then reports `truncated`. No caller has to say so, and
 * none can forget to.
 *
 * Secrets: the output leaves the worker's sandbox for the orchestrator's,
 * which holds less (a worker may push to the repository, an orchestrator
 * may not). Stored events are redacted one at a time, and a secret that
 * spans two chunks is in neither of them: joining the chunks would rebuild
 * it, and returning them apart would still hand over both parts.
 *
 * Only the runner that wrote the text can prevent that for good, by never
 * writing a secret it holds in two pieces of a turn, across tool events
 * and synthetic message IDs ({@link SecretStream}, the `redaction.stream`
 * capability). The server cannot: its registry lives in
 * memory, and after a restart it no longer knows a token it issued, which
 * is still valid and still in the log in two pieces. So the agent's text is
 * returned only when `streamRedacted` says the runner gave that guarantee.
 * Otherwise it is left out, and `textOmitted` says so; prompts, tool
 * titles, permission requests and errors are single events, redacted whole
 * when they were stored, and stay.
 *
 * What follows is the second line, for what the server knows and the
 * runner did not. The unit is the text of a turn, in the order the agent
 * wrote it, whatever lies between two runs of it (a prompt queued
 * meanwhile, a tool call, a new message id):
 * - every text is joined first, redacted next with `redactor`, and cut last
 *   (a cut made first could leave half of a secret);
 * - text that may have stopped in the middle of a secret loses an ending
 *   that is the start of one (`redactPartialTail`). That is the last run of
 *   text of a turn, unless the agent ended the turn itself (`end_turn`): it
 *   may still be written, or its turn was cancelled, failed or cut off, or
 *   the session was detached or ended, or the events after it are missing;
 * - text whose beginning may be missing loses a beginning that is the end
 *   of a secret (`redactPartialHead`). That is the first run of text after
 *   missing events, unless the `turn.started` of its turn comes after them
 *   and before it. An agent writes one message at a time, so the text after
 *   that run began later;
 * - all of this applies to the text of a turn as a whole: when a secret, or
 *   such a beginning or ending, spans the gap between two runs, the runs go
 *   out as one entry, at the first of them.
 *
 * What neither line can do: a redactor only knows the values it holds. A
 * secret the worker's runner did not hold when the text was written, and
 * the server does not hold now, is not recognised. And at either end of a
 * text, a part of a secret shorter than four characters is not.
 *
 * @param events - Consecutive events of the worker, in seq order (the
 *   server passes the last {@link MAX_ORCHESTRATOR_OUTPUT_EVENTS}).
 * @param options - The secret registry, whether the worker's runner redacts
 *   its text as a stream, and the size wanted.
 * @returns The entries, oldest first, whether they are only a part of the
 *   worker's output, and whether the agent's text was left out.
 */
export function recentWorkerOutput(
  events: readonly SessionEvent[],
  options: WorkerOutputOptions,
): WorkerOutputView {
  const { redactor } = options;
  const maxChars = options.maxChars ?? DEFAULT_ORCHESTRATOR_OUTPUT_CHARS;
  interface Draft {
    seq: number;
    ts: string;
    kind: OrchestratorOutputKind;
    text: string;
    /** Turn of a run of the agent's text; null for any other entry. */
    turn: string | null;
    /** Message of that run, so its next chunks join it. */
    message: string | null;
    /** True for a run of text whose beginning may be missing. */
    cut: boolean;
    /** True for a run of text that may have stopped in the middle of a secret. */
    open: boolean;
    /** True once `text` went through the redactor. */
    redacted: boolean;
  }
  /** The last run of text of the turn that may still be writing. */
  interface Writing {
    run: Draft;
    turnId: string;
  }
  let drafts: Draft[] = [];
  const tools = new Map<string, Draft>();
  const waiting = new Map<string, Draft>();
  // Events are missing before the first one given, or between two.
  let missing = false;
  // After missing events, the next run of text may have begun in them...
  let doubtful = false;
  // ...unless its turn started after them.
  const turnsStarted = new Set<string>();
  let writing = null as Writing | null;
  let previousSeq = 0;
  const add = (event: SessionEvent, kind: OrchestratorOutputKind, text: string): Draft => {
    const draft: Draft = {
      seq: event.seq,
      ts: event.ts,
      kind,
      text,
      turn: null,
      message: null,
      cut: false,
      open: false,
      redacted: false,
    };
    drafts.push(draft);
    return draft;
  };
  const dropWaiting = (): void => {
    if (waiting.size === 0) return;
    const gone = new Set(waiting.values());
    drafts = drafts.filter((draft) => !gone.has(draft));
    waiting.clear();
  };
  // The text being written stops here without the agent having ended its turn.
  const interrupt = (): void => {
    if (writing !== null) writing.run.open = true;
    writing = null;
  };
  for (const event of events) {
    if (event.seq !== previousSeq + 1) {
      missing = true;
      doubtful = true;
      turnsStarted.clear();
      interrupt();
    }
    previousSeq = event.seq;
    switch (event.type) {
      case 'user.message': {
        const { source, text } = event.payload;
        if (source === undefined) add(event, 'user_prompt', text);
        else
          add(
            event,
            source.kind === 'orchestrator' ? 'orchestrator_prompt' : 'automatic_prompt',
            text,
          );
        break;
      }
      case 'assistant.delta': {
        const { turnId, text } = event.payload;
        const message = `${turnId}:${event.payload.messageId}`;
        if (writing !== null && writing.run === drafts.at(-1) && writing.run.message === message) {
          writing.run.text += text;
        } else {
          // Text of another turn: the turn before it did not say how it ended.
          if (writing !== null && writing.turnId !== turnId) interrupt();
          const run = add(event, 'assistant', text);
          run.turn = turnId;
          run.message = message;
          run.cut = doubtful && !turnsStarted.has(turnId);
          doubtful = false;
          writing = { run, turnId };
        }
        break;
      }
      case 'tool.call':
        tools.set(
          `${event.payload.turnId}:${event.payload.toolCallId}`,
          add(event, 'tool', event.payload.title),
        );
        break;
      case 'tool.updated': {
        const tool = tools.get(`${event.payload.turnId}:${event.payload.toolCallId}`);
        if (tool !== undefined && event.payload.title !== undefined)
          tool.text = event.payload.title;
        break;
      }
      case 'tool.result': {
        const key = `${event.payload.turnId}:${event.payload.toolCallId}`;
        const tool = tools.get(key);
        if (tool !== undefined && event.payload.status === 'failed') tool.text += ' (failed)';
        tools.delete(key);
        break;
      }
      case 'permission.requested':
        waiting.set(
          `${event.payload.turnId}:${event.payload.requestId}`,
          add(event, 'permission', event.payload.title),
        );
        break;
      case 'permission.resolved': {
        const key = `${event.payload.turnId}:${event.payload.requestId}`;
        const request = waiting.get(key);
        if (request !== undefined) drafts = drafts.filter((draft) => draft !== request);
        waiting.delete(key);
        break;
      }
      case 'agent.error':
        add(event, 'error', event.payload.message);
        break;
      case 'turn.started':
        turnsStarted.add(event.payload.turnId);
        break;
      case 'turn.completed':
        if (writing?.turnId === event.payload.turnId) {
          // Only an agent that ended its turn itself wrote all it meant to.
          if (event.payload.stopReason === 'end_turn') writing = null;
          else interrupt();
        }
        dropWaiting();
        break;
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        interrupt();
        dropWaiting();
        break;
      default:
        break;
    }
  }
  // What is still being written may go on in an event that is not there yet.
  interrupt();

  // Without the runner's guarantee, the agent's text does not leave.
  let textOmitted = false;
  if (!options.streamRedacted) {
    textOmitted = drafts.some((draft) => draft.turn !== null && draft.text !== '');
    drafts = drafts.filter((draft) => draft.turn === null);
  }

  // The text of each turn, in the order it was written, in stretches: text
  // after missing events does not continue the text before them.
  const stretches = new Map<string, Draft[][]>();
  for (const draft of drafts) {
    if (draft.turn === null) continue;
    let ofTurn = stretches.get(draft.turn);
    if (ofTurn === undefined) {
      ofTurn = [];
      stretches.set(draft.turn, ofTurn);
    }
    const stretch = ofTurn.at(-1);
    if (stretch === undefined || draft.cut) ofTurn.push([draft]);
    else stretch.push(draft);
  }
  for (const ofTurn of stretches.values()) {
    for (const runs of ofTurn) {
      const beginningMissing = runs[0]?.cut === true;
      const endMissing = runs.at(-1)?.open === true;
      const redactText = (text: string, atStart: boolean, atEnd: boolean): string => {
        let result = redactor.redact(text);
        if (atStart && beginningMissing) result = redactor.redactPartialHead(result);
        if (atEnd && endMissing) result = redactor.redactPartialTail(result);
        return result;
      };
      const whole = redactText(runs.map((run) => run.text).join(''), true, true);
      const apart = runs.map((run, index) =>
        redactText(run.text, index === 0, index === runs.length - 1),
      );
      // Apart, the runs must say exactly what the whole says: otherwise a
      // secret, or a part of one at an end, spans a gap between two of them.
      const spanned = whole !== apart.join('');
      runs.forEach((run, index) => {
        if (spanned) run.text = index === 0 ? whole : '';
        else run.text = apart[index] ?? '';
        run.redacted = true;
      });
    }
  }

  const entries: OrchestratorOutputEntry[] = [];
  // NaN compares false with everything, so it would pass every limit below.
  let budget = Number.isNaN(maxChars)
    ? 0
    : Math.max(0, Math.min(Math.floor(maxChars), MAX_ORCHESTRATOR_OUTPUT_CHARS));
  let truncated = missing;
  for (let index = drafts.length - 1; index >= 0; index--) {
    const draft = drafts[index];
    if (draft === undefined || draft.text === '') continue;
    const limit =
      entries.length < MAX_ORCHESTRATOR_OUTPUT_ENTRIES
        ? Math.min(MAX_ORCHESTRATOR_OUTPUT_ENTRY_CHARS, budget)
        : 0;
    if (limit <= 0) {
      truncated = true;
      break;
    }
    // Joined, then redacted, then cut: in that order, see the remarks.
    const redacted = draft.redacted ? draft.text : redactor.redact(draft.text);
    if (redacted === '') continue;
    const text = cutToTail(redacted, limit);
    if (text === '') {
      truncated = true;
      break;
    }
    entries.push({
      seq: draft.seq,
      ts: draft.ts,
      kind: draft.kind,
      text,
      truncated: text.length < redacted.length,
    });
    budget -= text.length;
  }
  return { entries: entries.reverse(), truncated, textOmitted };
}

/** A worker an orchestrator created, from a `worker.spawned` event. */
export type SpawnedWorkerView = Omit<EventPayload<'worker.spawned'>, 'turnId'> & {
  /** Seq of the `worker.spawned` event. */
  seq: number;
  /** When the worker was created. */
  ts: string;
};

/** Workers an orchestrator created together: one "Spawned N agents" block. */
export interface SpawnGroupView {
  /** Turn the workers were created in, or null. */
  turnId: string | null;
  /** Seq of the group's first `worker.spawned` event. */
  seq: number;
  /** When the first worker was created. */
  ts: string;
  /** The workers, in creation order; never empty. */
  workers: SpawnedWorkerView[];
}

/**
 * Groups the workers an orchestrator created, for the "Spawned N agents"
 * blocks of its timeline.
 *
 * @remarks
 * A group is a run of `worker.spawned` events of one turn. What the chat
 * draws between two of them ends the run: the agent's text or reasoning
 * (`assistant.delta`, `reasoning.delta`), a prompt (`user.message`), an
 * error (`agent.error`), the turn's boundaries, runner recovery, and the
 * end of the session. Tool calls, permission requests and other events do not:
 * an agent that creates five workers with five tool calls, each one
 * approved, still shows one block.
 *
 * A group names its workers; it does not hold their state, which changes
 * after the event. The web app reads each worker's session from the project
 * stream and shows {@link spawnedWorkerStatus}.
 *
 * @param events - The orchestrator session's events, in seq order.
 * @returns The groups, oldest first.
 */
export function spawnGroups(events: readonly SessionEvent[]): SpawnGroupView[] {
  const groups: SpawnGroupView[] = [];
  // Whether the last group can still take a worker.
  let open = false;
  for (const event of events) {
    switch (event.type) {
      case 'worker.spawned': {
        const { turnId, ...worker } = event.payload;
        const spawned: SpawnedWorkerView = { ...worker, seq: event.seq, ts: event.ts };
        const last = open ? groups.at(-1) : undefined;
        if (last?.turnId === turnId) last.workers.push(spawned);
        else groups.push({ turnId, seq: event.seq, ts: event.ts, workers: [spawned] });
        open = true;
        break;
      }
      case 'assistant.delta':
      case 'reasoning.delta':
      case 'user.message':
      case 'agent.error':
      case 'turn.started':
      case 'turn.completed':
      case 'session.recovering':
      case 'session.detached':
      case 'session.stopped':
      case 'session.crashed':
      case 'session.failed':
        open = false;
        break;
      default:
        break;
    }
  }
  return groups;
}

/**
 * Returns what a "Spawned N agents" row shows for a worker now: the state
 * of its board card ("Working", "Awaiting review", "Needs your input").
 *
 * @remarks
 * How the web app keeps the rows live: it looks each `workerSessionId` up
 * in the sessions of the project stream, which the server already keeps
 * current (at most one frame per session per second), and calls this with
 * what it finds. A worker that is not in the stream's list is archived,
 * deleted, or older than the sessions the stream lists (it is bounded): the
 * app asks `GET /api/sessions/:id` once, and passes the session, or null
 * after a 404. Such a row shows the state of that moment and is no longer
 * live. No other stream and no event is needed.
 *
 * @param session - The worker's session as the app knows it now, or null
 *   when it no longer exists.
 * @returns Label, colour family and spinner, as for a board card;
 *   "Archived" or "Removed" for a worker that left the board.
 */
export function spawnedWorkerStatus(
  session: Pick<SessionSummary, 'archivedAt' | 'activity' | 'pullRequest'> | null,
): BoardStateInfo {
  if (session === null) return { label: 'Removed', tone: 'neutral', inProgress: false };
  if (session.archivedAt !== null) return { label: 'Archived', tone: 'neutral', inProgress: false };
  const placement = deriveBoardPlacement({
    role: 'worker',
    archived: false,
    activity: session.activity,
    pullRequest: session.pullRequest,
  });
  return BOARD_STATE_INFO[placement?.state ?? 'idle'];
}

/** Most suggestions an orchestrator home offers. */
export const MAX_ORCHESTRATOR_SUGGESTIONS = 8;

/** Longest label of a suggestion, in characters. */
export const MAX_ORCHESTRATOR_SUGGESTION_LABEL_LENGTH = 60;

/**
 * Schema of a suggestion of the orchestrator home: a chip under "What do
 * you want to work on?".
 *
 * @remarks
 * Choosing one puts `prompt` in the composer, where the user can still
 * change it before sending.
 */
export const OrchestratorSuggestionSchema = z.object({
  /** Stable key of the suggestion in its list. */
  id: z
    .string()
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Lowercase letters, digits, "_" and "-"'),
  /** Text of the chip ("Add tests"). */
  label: z.string().trim().min(1).max(MAX_ORCHESTRATOR_SUGGESTION_LABEL_LENGTH),
  /** Prompt the chip puts in the composer. */
  prompt: z.string().trim().min(1).max(MAX_PROMPT_LENGTH),
});

/** A suggestion of the orchestrator home. */
export type OrchestratorSuggestion = z.infer<typeof OrchestratorSuggestionSchema>;

/**
 * Suggestions of a project that defines none: the same four for every
 * project.
 *
 * @remarks
 * Static on purpose: suggestions derived from the repository or from its
 * pull requests would need the server to read them before the home shows.
 * The server returns this list in {@link OrchestratorHomeSchema}, so a
 * later version can return a project's own list without a change here.
 */
export const DEFAULT_ORCHESTRATOR_SUGGESTIONS: readonly OrchestratorSuggestion[] = [
  {
    id: 'review-changes',
    label: 'Review my changes',
    prompt:
      'Review the changes on the open pull requests of this project and tell me what to fix before merging.',
  },
  {
    id: 'add-tests',
    label: 'Add tests',
    prompt: 'Find the parts of this project that lack tests and add tests for them.',
  },
  {
    id: 'trace-request',
    label: 'Trace a request',
    prompt:
      'Trace how a request travels through this project, from its entry point to its response, and explain each step.',
  },
  {
    id: 'simplify-code',
    label: 'Simplify my code',
    prompt:
      'Find code in this project that can be made simpler without changing what it does, and simplify it.',
  },
];

/**
 * Schema of the orchestrator home of a project: the answer of
 * `GET /api/projects/:id/orchestrator` and of `POST` on the same path.
 *
 * @remarks
 * `session` is the project's orchestrator session: the one session with the
 * `orchestrator` role, of the project and of the signed-in user, that has
 * not been archived. Opening the home reserves it without allocating a
 * sandbox. It can be started or restarted on demand and is replaced when cleared.
 */
export const OrchestratorHomeSchema = z.object({
  projectId: IdSchema,
  /** The current conversation, or null before it has been opened. */
  session: SessionSummarySchema.nullable(),
  /** Suggestions for the home, in display order. */
  suggestions: z.array(OrchestratorSuggestionSchema).max(MAX_ORCHESTRATOR_SUGGESTIONS),
});

/** The orchestrator home of a project. */
export type OrchestratorHome = z.infer<typeof OrchestratorHomeSchema>;

/**
 * Schema of `POST /api/projects/:id/orchestrator`: starts the current
 * conversation's runner, creating the conversation if needed.
 *
 * @remarks
 * 201 with the {@link OrchestratorHomeSchema} when the session was created,
 * 200 when it existed. The agent settings apply only to the first start.
 */
export const EnsureOrchestratorRequestSchema = z.object({
  accountId: IdSchema.nullable().optional(),
  /** When set, refuses to start a different conversation after a concurrent Clear. */
  sessionId: IdSchema.optional(),
  /** Omit to use the project's resolved orchestrator agent. */
  driver: AgentDriverIdSchema.optional(),
  /** Model; null or absent: the driver's default. */
  model: ModelIdSchema.nullish().transform((value) => value ?? null),
  /** Effort; null or absent: the default. */
  effort: AgentEffortSchema.nullish().transform((value) => value ?? null),
  /**
   * Absent: as for a new session; the server reads the raw body, see
   * `CreateSessionRequestSchema`.
   */
  approvalMode: ApprovalModeSchema.default(LEGACY_APPROVAL_MODE),
  /**
   * Agent options that are on (fast mode, Ultracode, auto-compact window),
   * as for a new session: applied when the agent starts, before the first
   * turn, and refused (400) when the driver or the model does not take one.
   * Absent: none. Like the agent settings, only for the first start.
   */
  agentOptions: AgentOptionsSchema.optional(),
});

/** Body of `POST /api/projects/:id/orchestrator`. */
export type EnsureOrchestratorRequest = z.input<typeof EnsureOrchestratorRequestSchema>;
