import { z } from 'zod';
import { IdSchema } from './common.js';
import { SessionStatusSchema } from './status.js';

/** Capability required for linked worktrees and coordinated sandbox sleep. */
export const SHARED_SANDBOX_CAPABILITY = 'sandbox.shared';

/** Runner environment variable naming the session addressed by a shared wake. */
export const SANDBOX_WAKE_SESSION_ENV = 'ORCH_SANDBOX_WAKE_SESSION';

/** Upper bound for an installation's configurable concurrent membership. */
export const MAX_SANDBOX_SESSIONS = 32;

/** The source session whose sandbox an explicitly shared session joins. */
export const ShareSandboxWithSessionSchema = IdSchema.optional();

/** Session membership visible to the owner of the sandbox. */
export const SandboxSharingSchema = z.object({
  limit: z.number().int().min(1).max(MAX_SANDBOX_SESSIONS),
  sessions: z.array(
    z.object({
      id: IdSchema,
      title: z.string(),
      status: SessionStatusSchema,
    }),
  ),
});

/** Session IDs that must quiesce together on the same runner. */
export const SandboxSleepSessionsSchema = z
  .array(IdSchema)
  .min(2)
  .max(MAX_SANDBOX_SESSIONS)
  .optional();
