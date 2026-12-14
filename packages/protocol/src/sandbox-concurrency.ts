import { z } from 'zod';

/** Policy defaults for active sandboxes. Omitted entries inherit the instance defaults. */
export const SandboxConcurrencySchema = z.strictObject({
  perUser: z.int().min(0).max(1_000_000).optional(),
  perProject: z.int().min(0).max(1_000_000).optional(),
});
