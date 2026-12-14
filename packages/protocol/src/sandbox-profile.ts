import { z } from 'zod';

/** Runtime isolation profile used for newly provisioned sandbox compute. */
export const SandboxProfileSchema = z.enum(['standard', 'hardened']);

/** Runtime isolation profile used for newly provisioned sandbox compute. */
export type SandboxProfile = z.infer<typeof SandboxProfileSchema>;
