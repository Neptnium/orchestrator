import { z } from 'zod';
import { IdSchema } from './common.js';
import { SandboxSleepSessionsSchema } from './shared-sandboxes.js';

/** Idle timeout in minutes. Zero disables idle stops. */
export const SandboxIdleMinutesSchema = z.number().min(0).max(525600);

/** Sandbox runner exit status after a graceful stop that preserves its workspace. */
export const SANDBOX_SUSPENDED_EXIT_CODE = 75;

/** Time without a server before suspension, capped to fit Node's timer. Zero disables it. */
export const SandboxOrphanStopMinutesSchema = z.coerce.number().min(0).max(35_791);

/** Runner capability required before an idle stop can be attempted. */
export const SANDBOX_SLEEP_CAPABILITY = 'sandbox.sleep';

/** Commands the runner to quiesce one session without detaching it. */
export const SandboxSleepCommandSchema = z.object({
  kind: z.literal(SANDBOX_SLEEP_CAPABILITY),
  commandId: IdSchema,
  sessionId: IdSchema,
  sessionIds: SandboxSleepSessionsSchema,
});

/** Confirms that the driver closed and all prior events were buffered. */
export const SandboxSleepingEventSchema = z.object({ commandId: IdSchema });

/** Runner environment variable identifying the current wake attempt. */
export const SANDBOX_WAKE_ATTEMPT_ENV = 'ORCH_SANDBOX_WAKE_ATTEMPT';

/** Driver restored its conversation, or reported a startup failure. */
export const SandboxResumeEventSchema = z.object({
  attemptId: IdSchema,
  error: z.string().max(4096).nullable(),
});
