import {
  type AgentAccountAgent,
  type AgentLogin,
  type AgentLoginFailureCode,
  AgentLoginFailureCodeSchema,
} from '@app/protocol';
import type { AgentLoginRow } from '../db/schema.js';
import { incompatibleSandboxImageMessage } from '../sandbox/sandbox-provider.js';

/** What the user reads for each failure, per agent. */
const FAILURE_MESSAGES: Readonly<
  Record<AgentLoginFailureCode, (agent: AgentAccountAgent, image: string) => string>
> = {
  cli_unavailable: (agent) =>
    `${cliName(agent)} could not start in the sign-in sandbox: the server needs the agents image (start the stack with --profile agents)`,
  no_login_url: (agent) =>
    `${cliName(agent)} did not show a sign-in page in time. Start again; if it keeps failing, use a pasted key or token`,
  code_rejected: (agent) =>
    `${cliName(agent)} did not accept the code. Start again and paste the whole code the page shows`,
  cli_failed: (agent) =>
    agent === 'codex'
      ? 'Codex ended the sign-in with an error: the code expired, was refused, or device code sign-in is not enabled for your ChatGPT account'
      : 'Claude Code ended the sign-in with an error. Start again',
  sandbox_failed: () => 'The sign-in sandbox could not start or stopped. Start again',
  image_incompatible: (_agent, image) => incompatibleSandboxImageMessage(image, true),
  runner_timeout: () =>
    'The sign-in sandbox did not report progress in time. Check that the agents image is current and the runner can reach the server, then try again.',
  probe_signed_out: () => 'Sign in again to refresh this account’s models.',
  code_lost: (agent) =>
    `The code did not reach ${cliName(agent)} (the connection dropped). Start again and paste the new code`,
};

/**
 * Name of an agent's CLI, in messages.
 *
 * @param agent - The agent.
 * @returns `Claude Code` or `Codex`.
 */
function cliName(agent: AgentAccountAgent): string {
  return agent === 'claude-code' ? 'Claude Code' : 'Codex';
}

/**
 * Builds the API view of a sign-in.
 *
 * @remarks
 * Never carries the code the user pasted: only the address the CLI printed
 * and, for Codex, the one-time code to enter on the vendor's page.
 *
 * @param row - The sign-in.
 * @param image - The configured agents image, for startup errors.
 * @returns `AgentLogin`.
 */
export function agentLoginView(row: AgentLoginRow, image: string): AgentLogin {
  const failure = AgentLoginFailureCodeSchema.safeParse(row.failure);
  return {
    id: row.id,
    agent: row.agent,
    accountId: row.account_id,
    status: row.status,
    url: row.url,
    userCode: row.user_code,
    needsCode: row.agent === 'claude-code',
    failure:
      row.status === 'failed'
        ? {
            code: failure.success ? failure.data : 'sandbox_failed',
            message: FAILURE_MESSAGES[failure.success ? failure.data : 'sandbox_failed'](
              row.agent,
              image,
            ),
          }
        : null,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}
