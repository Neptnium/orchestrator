import { z } from 'zod';
import {
  AgentAccountLabelSchema,
  AgentAccountSchema,
  type AgentAccount,
} from './agent-accounts.js';
import { usesModelProvider } from './agent-support.js';
import { IdSchema } from './common.js';
import { MODEL_GATEWAY_API_OF_DRIVER } from './model-gateway.js';

/**
 * Tells whether an account's key stays on the server for gateway requests.
 * @param account - Agent and credential kind.
 * @returns True for API keys of gateway-backed agents.
 */
export function agentAccountUsesGateway(account: Pick<AgentAccount, 'agent' | 'kind'>): boolean {
  return (
    account.kind === 'api_key' &&
    (MODEL_GATEWAY_API_OF_DRIVER[account.agent] !== null || usesModelProvider(account.agent))
  );
}

/** The account options available in one organization, with per-user defaults. */
export const AgentAccountOptionsSchema = z.object({
  accounts: z.array(
    AgentAccountSchema.extend({
      source: z.enum(['personal', 'shared', 'organization']),
    }),
  ),
});

/** Account options returned to a session creator. */
export type AgentAccountOptions = z.infer<typeof AgentAccountOptionsSchema>;

/** Replaces an account's label. */
export const RenameAgentAccountSchema = z.strictObject({ label: AgentAccountLabelSchema });

/** Grants account use to selected members, or to all members for an organization account. */
export const AgentAccountSharingSchema = z.strictObject({
  everyone: z.boolean(),
  memberIds: z.array(IdSchema).max(1000),
});

/** Current account access or a replacement for it. */
export type AgentAccountSharing = z.infer<typeof AgentAccountSharingSchema>;

/** Organization policy for credentials delivered into member sandboxes. */
export const AgentAccountPolicySchema = z.strictObject({
  allowSandboxSharing: z.boolean(),
});

/** Organization policy response. */
export type AgentAccountPolicy = z.infer<typeof AgentAccountPolicySchema>;

/** Warning shown when sharing grants access to a credential inside the sandbox. */
export const SANDBOX_ACCOUNT_SHARING_WARNING =
  'People who use this account have root in their sandbox. They can copy its credential and read files in the sign-in home, including any CLI history stored there. Consumer subscription terms prohibit sharing a personal subscription. Revoking access cannot recover a copy.';

/** The account for the next turn. Null resolves the user's current default. */
export const SelectSessionAccountSchema = z.strictObject({ accountId: IdSchema.nullable() });

/** Usage totals for each member who used an account. */
export const AgentAccountUsageSchema = z.array(
  z.object({
    userId: IdSchema,
    email: z.string(),
    turns: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
  }),
);

/** Total reported model usage by a member on the account. */
export type AgentAccountMemberUsage = z.infer<typeof AgentAccountUsageSchema>[number];

/** Detach reason used to shut down a sandbox with a revoked credential. */
export const AGENT_ACCOUNT_REVOKED = 'agent_account_revoked';

/** Runner environment variable naming the file copied from a shared, read-only sign-in home. */
export const SHARED_AGENT_HOME_FILE_ENV = 'ORCH_SHARED_AGENT_HOME_FILE';
