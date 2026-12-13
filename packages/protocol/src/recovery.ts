import { z } from 'zod';
import { IdSchema } from './common.js';
import { GitRefTextSchema, GitShaSchema } from './git.js';

/** Capability for rebuilding a runner buffer using the server's committed sequence. */
export const SESSION_RECOVERY_CAPABILITY = 'session.recovery';

/** Workspaces the runner can verify independently of its event buffers. */
export const RecoveryWorkspacesSchema = z.array(IdSchema);

/** A recovery attach reuses the existing workspace after losing the buffer. */
export const RecoveryAttachSchema = z.literal(true);

/** Committed branch state that lets a replacement buffer resume observing pushes. */
export const RecoveryBranchStateSchema = z.object({
  branch: GitRefTextSchema,
  baseBranch: GitRefTextSchema.nullable(),
  baseCommit: GitShaSchema.nullable(),
  headCommit: GitShaSchema.nullable(),
});

/** Branch state restored alongside a replacement buffer. */
export type RecoveryBranchState = z.infer<typeof RecoveryBranchStateSchema>;

/** Server-written boundary between the preserved history and the replacement runtime. */
export const SessionRecoveringPayloadSchema = z.object({
  /** Highest seq committed before recovery started. */
  lastStoredSeq: z.int().min(0),
  /** What was lost and what the user can do next. */
  message: z.string(),
});
