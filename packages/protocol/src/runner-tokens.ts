import { z } from 'zod';

/**
 * What a runner token allows. The server stores a token's scopes with its
 * hash and checks the one each use needs; the token itself stays opaque.
 *
 * @remarks
 * - `events`: the runner WebSocket (`RUNNER_WS_PATH`), so sending events,
 *   acknowledging and rejecting commands, answering the server's requests
 *   and calling the orchestrator tools; and the routes that serve a
 *   session's own data to its runner: its environment
 *   (`runnerEnvironmentPath`), its prompt attachments
 *   (`runnerAttachmentPath`) and its artifact uploads
 *   (`runnerArtifactUploadPath`).
 * - `agent_credential`: reading the agent's credential.
 * - `git`: getting git credentials (`runnerGitCredentialPath`).
 * - `agent_host`: exchanging tool requests for a hosted session.
 *
 * A token without the scope a
 * use needs is refused with `insufficient_scope`.
 */
export const RUNNER_TOKEN_SCOPES = ['events', 'agent_credential', 'git', 'agent_host'] as const;

/** Schema of a runner token scope. */
export const RunnerTokenScopeSchema = z.enum(RUNNER_TOKEN_SCOPES);

/** A runner token scope, see {@link RUNNER_TOKEN_SCOPES}. */
export type RunnerTokenScope = z.infer<typeof RunnerTokenScopeSchema>;

/**
 * Why a runner token is refused, on the WebSocket and on every runner route.
 *
 * @remarks
 * - `unauthorized`: no token, an unknown one, one presented from an address
 *   that is not its sandbox's, or one of a sandbox that no longer accepts
 *   runners. A deleted sandbox's tokens are unknown.
 * - `token_superseded`: the token was issued for an earlier generation of
 *   its sandbox. Each sandbox has a generation, stored by the server; a
 *   token is bound to the generation it was issued for, and stopping the
 *   sandbox, its crash or failure, and provisioning it again each start a
 *   new one. The token is refused from then on, also on a connection
 *   opened before: its next frame closes it.
 * - `insufficient_scope`: the token is valid but lacks the scope this use
 *   needs (see {@link RUNNER_TOKEN_SCOPES}).
 *
 * None is worth retrying with the same token. The route-specific error
 * codes of the runner routes start with these.
 */
export const RUNNER_AUTH_ERROR_CODES = [
  'unauthorized',
  'token_superseded',
  'insufficient_scope',
] as const;

/** Schema of a runner token refusal code. */
export const RunnerAuthErrorCodeSchema = z.enum(RUNNER_AUTH_ERROR_CODES);

/** A runner token refusal code, see {@link RUNNER_AUTH_ERROR_CODES}. */
export type RunnerAuthErrorCode = z.infer<typeof RunnerAuthErrorCodeSchema>;

/** HTTP status of each runner token refusal: 401 for an invalid token, 403 for a missing scope. */
export const RUNNER_AUTH_HTTP_STATUS: Readonly<Record<RunnerAuthErrorCode, number>> = {
  unauthorized: 401,
  token_superseded: 401,
  insufficient_scope: 403,
};
