import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';

/** Milliseconds between heartbeats for an open session page. */
export const SESSION_HEARTBEAT_MS = 20_000;

/** Milliseconds a viewer remains present after their last heartbeat. */
export const SESSION_VIEWER_TTL_MS = 45_000;

/** Milliseconds a composer lease lasts after acquiring or renewing it. */
export const COMPOSER_LEASE_TTL_MS = 30_000;

/** An account currently viewing a session. Multiple tabs count as one viewer. */
export const SessionViewerSchema = z.object({
  userId: IdSchema,
  name: z.string().min(1),
});

/** A viewer whose presence has not expired. */
export type SessionViewer = z.infer<typeof SessionViewerSchema>;

/** The latest composer lease and its state at the time of a snapshot. */
export const ComposerLeaseSchema = SessionViewerSchema.extend({
  active: z.boolean(),
  expiresAt: TimestampSchema,
});

/** A composer lease and whether it is still active. */
export type ComposerLease = z.infer<typeof ComposerLeaseSchema>;

/** A session's presence and composer controls visible to the requesting account. */
export const SessionPresenceSchema = z.object({
  viewers: SessionViewerSchema.array(),
  sharedComposer: z.boolean(),
  lease: ComposerLeaseSchema.nullable(),
  canTakeOver: z.boolean(),
  /** Server time for scheduling a refresh at lease expiry despite clock skew. */
  asOf: TimestampSchema,
});

/** The current presence and shared composer state for a session reader. */
export type SessionPresence = z.infer<typeof SessionPresenceSchema>;
