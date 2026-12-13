import { z } from 'zod';
import { IdSchema } from './common.js';

/** Capability for rebuilding a runner buffer using the server's committed sequence. */
export const SESSION_RECOVERY_CAPABILITY = 'session.recovery';

/** Workspaces the runner can verify independently of its event buffers. */
export const RecoveryWorkspacesSchema = z.array(IdSchema);

/** A recovery attach reuses the existing workspace after losing the buffer. */
export const RecoveryAttachSchema = z.literal(true);

/** Server-written boundary between the preserved history and the replacement runtime. */
export const SessionRecoveringPayloadSchema = z.object({
  /** Highest seq committed before recovery started. */
  lastStoredSeq: z.int().min(0),
  /** What was lost and what the user can do next. */
  message: z.string(),
});
