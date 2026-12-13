import {
  type AddAgentAccountRequest,
  type AgentAccount,
  AgentAccountErrorSchema,
  AgentAccountSchema,
  type AgentAccountAgent,
  type AgentLoginAgent,
  AGENT_ACCOUNTS_API_PATH,
  AGENT_ACCOUNTS_DEFAULT_PATH,
  AGENT_LOGINS_PATH,
  type AgentAccountsList,
  AgentAccountsListSchema,
  type AgentLogin,
  AgentLoginSchema,
  agentAccountPath,
  agentLoginCancelPath,
  agentLoginCodePath,
  agentLoginPath,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid, errorMessage } from '../../lib/http';

/*
 * Agent account routes of the REST API (docs/protocol.md, "Agent
 * accounts"), for the logged-in user's own accounts. Responses are
 * validated with the protocol schemas, which refuse an account carrying any
 * field they do not know (a key, a token): such a response fails instead of
 * being shown. Pasted secrets and sign-in codes are sent with plain requests,
 * never kept by the query client.
 */

/** Shown when the server answers the page's routes with its own 404: it predates them. */
export const MISSING_ROUTES_TEXT =
  'This server does not manage agent accounts yet. Update it to add your own keys and sign-ins.';

/**
 * `GET /api/agent-accounts`.
 *
 * @param signal - Cancels the request.
 * @returns The accounts, each agent's credential source and running sign-ins.
 * @throws ApiRequestError, 404 from a server without the routes.
 */
export function fetchAgentAccounts(signal?: AbortSignal): Promise<AgentAccountsList> {
  return apiJson('GET', AGENT_ACCOUNTS_API_PATH, AgentAccountsListSchema, undefined, signal);
}

/**
 * `POST /api/agent-accounts`: stores a pasted key or token (write-only).
 *
 * @param request - Agent, secret and optional label.
 * @returns The account, masked.
 * @throws ApiRequestError `invalid_secret`, `encryption_key_missing`, `limit_reached`.
 */
export function addAgentAccount(request: AddAgentAccountRequest): Promise<AgentAccount> {
  return apiJson('POST', AGENT_ACCOUNTS_API_PATH, AgentAccountSchema, request);
}

/**
 * `DELETE /api/agent-accounts/:id`.
 *
 * @param accountId - The account.
 * @returns Resolves once removed.
 * @throws ApiRequestError `not_found`.
 */
export function removeAgentAccount(accountId: string): Promise<void> {
  return apiVoid('DELETE', agentAccountPath(accountId));
}

/**
 * `PUT /api/agent-accounts/default`.
 *
 * @param agent - The agent.
 * @param accountId - A ready account of it, or null for none.
 * @returns The list after the change.
 * @throws ApiRequestError `not_found` or `not_ready`.
 */
export function setDefaultAgentAccount(
  agent: AgentAccountAgent,
  accountId: string | null,
): Promise<AgentAccountsList> {
  return apiJson('PUT', AGENT_ACCOUNTS_DEFAULT_PATH, AgentAccountsListSchema, {
    agent,
    accountId,
  });
}

/**
 * `POST /api/agent-accounts/logins`: starts the agent CLI's own sign-in.
 *
 * @param agent - The agent.
 * @param accountId - Existing sign-in account to retry, when provided.
 * @returns The sign-in.
 * @throws ApiRequestError `encryption_key_missing` or `limit_reached`.
 */
export function startAgentLogin(agent: AgentLoginAgent, accountId?: string): Promise<AgentLogin> {
  return apiJson('POST', AGENT_LOGINS_PATH, AgentLoginSchema, { agent, accountId });
}

/**
 * `GET /api/agent-accounts/logins/:id`.
 *
 * @param loginId - The sign-in.
 * @param signal - Cancels the request.
 * @returns The sign-in.
 * @throws ApiRequestError `not_found`.
 */
export function fetchAgentLogin(loginId: string, signal?: AbortSignal): Promise<AgentLogin> {
  return apiJson('GET', agentLoginPath(loginId), AgentLoginSchema, undefined, signal);
}

/**
 * `POST /api/agent-accounts/logins/:id/code`: the code from Claude's page.
 *
 * @param loginId - The sign-in.
 * @param code - The code.
 * @returns The sign-in, `verifying`.
 * @throws ApiRequestError `login_closed`.
 */
export function submitAgentLoginCode(loginId: string, code: string): Promise<AgentLogin> {
  return apiJson('POST', agentLoginCodePath(loginId), AgentLoginSchema, { code });
}

/**
 * `POST /api/agent-accounts/logins/:id/cancel`.
 *
 * @param loginId - The sign-in.
 * @returns The sign-in.
 */
export function cancelAgentLogin(loginId: string): Promise<AgentLogin> {
  return apiJson('POST', agentLoginCancelPath(loginId), AgentLoginSchema);
}

/**
 * Tells whether an error is the server's own 404 for a route it does not
 * have (no agent account code): a server from before agent accounts.
 *
 * @param error - Any thrown value.
 * @returns True for such an answer.
 */
export function isMissingRoute(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    error.status === 404 &&
    !AgentAccountErrorSchema.safeParse(error.body).success
  );
}

/**
 * The sentence to show for a failed request.
 *
 * @param error - Any thrown value.
 * @returns The server's message for an agent account error, else a generic one.
 */
export function agentAccountErrorText(error: unknown): string {
  if (isMissingRoute(error)) return MISSING_ROUTES_TEXT;
  return errorMessage(error);
}
