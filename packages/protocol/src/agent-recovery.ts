import { z } from 'zod';
import { AgentAccountLabelSchema } from './agent-accounts.js';
import { AgentLoginAgentSchema } from './agent-support.js';
import { IdSchema } from './common.js';

/** Session-visible recovery status. A null result means the turn no longer needs recovery. */
export const AgentRecoverySchema = z
  .object({
    label: AgentAccountLabelSchema,
    ownerName: z.string().nullable(),
    connected: z.boolean(),
    canRetry: z.boolean(),
    retryCommandId: IdSchema.nullable(),
    signIn: z
      .object({
        agent: AgentLoginAgentSchema,
        accountId: IdSchema,
        organizationId: IdSchema.nullable(),
      })
      .nullable(),
  })
  .nullable();

/** Account recovery status scoped to one failed turn and viewer. */
export type AgentRecovery = z.infer<typeof AgentRecoverySchema>;
