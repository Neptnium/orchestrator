import { z } from 'zod';
import { AgentDriverIdSchema, IdSchema, SeqSchema, TimestampSchema } from './common.js';

/*
 * Session events: the append-only history of a session.
 *
 * Each event has a `type` and a `payload` whose shape depends on the type.
 * Some types are written only by the server (before a runner owns the session
 * or after the session ended), the others only by the runner. See
 * ARCHITECTURE.md, "Event log and resend protocol".
 */

/** Schema of a non-empty identifier chosen by a runner or driver (turn, message, tool call, request). */
export const LocalIdSchema = z.string().min(1).max(200);

/** Payload schemas, one per event type. */
export const EventPayloadSchemas = {
  /** Written by the server when the session is created. Always seq 1. */
  'session.created': z.object({
    name: z.string(),
    repoUrl: z.string().nullable(),
    driver: AgentDriverIdSchema,
    sandboxId: IdSchema,
  }),
  /** Written by the runner once the workspace is prepared and the driver started. */
  'session.ready': z.object({
    workdir: z.string(),
    driver: AgentDriverIdSchema,
    runnerVersion: z.string(),
  }),
  /** Written by the runner before cloning the repository. */
  'workspace.cloning': z.object({ repoUrl: z.string() }),
  /** Written by the runner when the workspace is ready (cloned or empty). */
  'workspace.ready': z.object({
    path: z.string(),
    repoUrl: z.string().nullable(),
    commit: z.string().nullable(),
  }),
  /** Written by the runner when it accepts a prompt command, so the prompt is part of the history. */
  'user.message': z.object({ commandId: IdSchema, text: z.string() }),
  /** Written by the runner when the driver starts processing a prompt. */
  'turn.started': z.object({ turnId: LocalIdSchema }),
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
  /** The agent started a tool call. */
  'tool.call': z.object({
    turnId: LocalIdSchema,
    toolCallId: LocalIdSchema,
    name: z.string(),
    title: z.string(),
    kind: z.enum([
      'read',
      'edit',
      'delete',
      'move',
      'search',
      'execute',
      'fetch',
      'think',
      'other',
    ]),
    input: z.unknown(),
  }),
  /** A tool call finished. `output` may be truncated; the full text is then in the blob store. */
  'tool.result': z.object({
    turnId: LocalIdSchema,
    toolCallId: LocalIdSchema,
    status: z.enum(['completed', 'failed']),
    output: z.string(),
    truncated: z.boolean().default(false),
    blobKey: z.string().nullable().default(null),
  }),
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
  /** A permission request was answered by the user, or cancelled with its turn. */
  'permission.resolved': z.object({
    turnId: LocalIdSchema,
    requestId: LocalIdSchema,
    decision: z.enum(['allow', 'deny']),
    optionId: LocalIdSchema.nullable(),
    source: z.enum(['user', 'cancelled']),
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
