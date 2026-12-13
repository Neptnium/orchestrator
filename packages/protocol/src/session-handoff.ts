import { z } from 'zod';
import { AgentEffortSchema, ModelIdSchema } from './agent.js';
import { AgentDriverIdSchema, IdSchema, MAX_PROMPT_LENGTH } from './common.js';

/** The maximum size of the optional teammate note. */
export const MAX_TRANSFER_NOTE_LENGTH = 4_000;

/** A teammate eligible to own a session in its project. */
export const HandoffReceiverSchema = z.object({ id: IdSchema, email: z.string() });

/** A teammate eligible to receive a session. */
export type HandoffReceiver = z.infer<typeof HandoffReceiverSchema>;

/** Body of the ownership transfer route. */
export const TransferSessionRequestSchema = z.strictObject({
  receiverId: IdSchema,
  note: z.string().trim().min(1).max(MAX_TRANSFER_NOTE_LENGTH).optional(),
});

/** Body of the ownership transfer route. */
export type TransferSessionRequest = z.infer<typeof TransferSessionRequestSchema>;

/** Body of the route that starts a successor with the reviewed note. */
export const ContinueSessionRequestSchema = z.strictObject({
  draftId: IdSchema,
  driver: AgentDriverIdSchema,
  model: ModelIdSchema.nullable(),
  effort: AgentEffortSchema.nullable().optional(),
  note: z.string().trim().min(1).max(MAX_PROMPT_LENGTH),
});

/** Body of the route that starts a successor. */
export type ContinueSessionRequest = z.infer<typeof ContinueSessionRequestSchema>;

/** How far a continuation has progressed. */
export const ContinuationSchema = z.object({
  id: IdSchema,
  status: z.enum(['writing', 'draft', 'starting', 'continued', 'failed']),
  note: z.string().nullable(),
  successorId: IdSchema.nullable(),
  error: z.string().nullable(),
});

/** A continuation draft or the result of launching it. */
export type Continuation = z.infer<typeof ContinuationSchema>;

/** The identities and optional note recorded on an ownership change. */
export const SessionTransferredPayloadSchema = z.object({
  commandId: IdSchema,
  actorId: IdSchema,
  fromUserId: IdSchema,
  toUserId: IdSchema,
  fromEmail: z.string(),
  toEmail: z.string(),
  actorEmail: z.string(),
  note: z.string().max(MAX_TRANSFER_NOTE_LENGTH).nullable(),
});

/** The session at the other end of a continuation. */
export const SessionContinuationLinkPayloadSchema = z.object({ sessionId: IdSchema });
