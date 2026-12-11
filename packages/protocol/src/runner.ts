import { z } from 'zod';
import {
  AgentDriverIdSchema,
  IdSchema,
  MAX_PROMPT_LENGTH,
  PROTOCOL_VERSION,
  SeqSchema,
} from './common.js';
import { SessionEventSchema } from './events.js';
import { EventChunkMessageSchema } from './frames.js';

/*
 * Runner ↔ server WebSocket messages and runner commands.
 * Every message is one JSON text frame with a `type` discriminator.
 */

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
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.prompt'),
    text: z.string().min(1).max(MAX_PROMPT_LENGTH),
  }),
  z.object({
    ...commandBase,
    kind: z.literal('session.permission'),
    requestId: z.string().min(1),
    decision: z.enum(['allow', 'deny']),
    optionId: z.string().nullable(),
  }),
  z.object({ ...commandBase, kind: z.literal('session.cancel') }),
  z.object({ ...commandBase, kind: z.literal('session.detach'), reason: z.string() }),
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
