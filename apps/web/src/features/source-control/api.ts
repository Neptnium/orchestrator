import {
  GITHUB_APP_MANIFEST_PATH,
  GITLAB_APPLICATIONS_PATH,
  gitLabAuthorizePath,
  GitHubManifestStartSchema,
  GitLabAuthorizationStartSchema,
  instanceRepositoryGrantPath,
  INSTANCE_REPOSITORY_GRANTS_PATH,
  organizationRepositoryGrantsPath,
  RepositoryGrantListSchema,
  RepositoryGrantSchema,
  SOURCE_CONTROL_CONNECTIONS_PATH,
  SOURCE_CONTROL_OPTIONS_PATH,
  SourceControlApiErrorSchema,
  SourceControlConnectionListSchema,
  SourceControlConnectionSchema,
  SourceControlOptionsSchema,
  SourceControlRepositoryInventorySchema,
  sourceControlCheckPath,
  sourceControlConnectionPath,
  sourceControlRepositoriesPath,
  type CreateRepositoryGrantRequest,
  type GitHubManifestStart,
  type GitLabAuthorizationStart,
  type RegisterGitLabRequest,
  type RepositoryGrant,
  type SourceControlConnection,
  type SourceControlConnectionList,
  type SourceControlErrorCode,
  type SourceControlOptions,
  type SourceControlRepositoryInventory,
  type StartGitHubAppRequest,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid, errorMessage } from '../../lib/http';
import { ENCRYPTION_KEY_FIX_TEXT } from '../project-settings/encryption-key';

/*
 * Source control routes of the REST API (docs/protocol.md, "Source
 * control", "Routes"), for admins. Responses are validated with the
 * protocol schemas, which refuse a connection carrying any field they do not
 * know (a key, a token): such a response fails instead of being shown.
 */

/**
 * `GET /api/source-control/options`: what the page needs before it starts
 * a connection.
 *
 * @param signal - Cancels the request.
 * @returns The options.
 * @throws ApiRequestError: 403 for an account that is not an admin, 404
 *   from a server without the routes.
 */
export function fetchSourceControlOptions(signal?: AbortSignal): Promise<SourceControlOptions> {
  return apiJson('GET', SOURCE_CONTROL_OPTIONS_PATH, SourceControlOptionsSchema, undefined, signal);
}

/**
 * `GET /api/source-control/connections`: every connection, oldest first,
 * the environment's App included.
 *
 * @param signal - Cancels the request.
 * @returns The connections.
 * @throws ApiRequestError as {@link fetchSourceControlOptions}.
 */
export function fetchSourceControlConnections(
  signal?: AbortSignal,
): Promise<SourceControlConnectionList> {
  return apiJson(
    'GET',
    SOURCE_CONTROL_CONNECTIONS_PATH,
    SourceControlConnectionListSchema,
    undefined,
    signal,
  );
}

/**
 * Reads the provider inventory for one connection.
 * @param connectionId - Connection to list.
 * @param signal - Cancels the request.
 * @returns Repository names visible to the connection.
 */
export function fetchConnectionRepositories(
  connectionId: string,
  signal?: AbortSignal,
): Promise<SourceControlRepositoryInventory> {
  return apiJson(
    'GET',
    sourceControlRepositoriesPath(connectionId),
    SourceControlRepositoryInventorySchema,
    undefined,
    signal,
  );
}

/**
 * Reads all grants of one organization, including stale grants.
 * @param organizationId - Organization to list.
 * @param signal - Cancels the request.
 * @returns The organization's repository grants.
 */
export function fetchRepositoryGrants(
  organizationId: string,
  signal?: AbortSignal,
): Promise<RepositoryGrant[]> {
  return apiJson(
    'GET',
    organizationRepositoryGrantsPath(organizationId),
    RepositoryGrantListSchema,
    undefined,
    signal,
  );
}

/**
 * Authorizes use of a repository on a connection for an organization.
 * @param input - Organization, connection and exact repository pattern.
 * @returns The created grant.
 */
export function authorizeRepository(input: CreateRepositoryGrantRequest): Promise<RepositoryGrant> {
  return apiJson('POST', INSTANCE_REPOSITORY_GRANTS_PATH, RepositoryGrantSchema, input);
}

/**
 * Revokes one exact grant.
 * @param grantId - Grant to revoke.
 * @returns Resolves when revoked.
 */
export function revokeRepositoryGrant(grantId: string): Promise<void> {
  return apiVoid('DELETE', instanceRepositoryGrantPath(grantId));
}

/**
 * `POST /api/source-control/connections/:id/check`: asks the provider about
 * a connection now.
 *
 * @param connectionId - The connection.
 * @returns The connection after the check.
 * @throws ApiRequestError: 404 `not_found`, 429 `rate_limited`, 502
 *   `host_unavailable`.
 */
export function checkSourceControlConnection(
  connectionId: string,
): Promise<SourceControlConnection> {
  return apiJson('POST', sourceControlCheckPath(connectionId), SourceControlConnectionSchema);
}

/**
 * `DELETE /api/source-control/connections/:id`: takes a connection out of
 * use at once (the server cleans up its sandbox tokens afterwards).
 *
 * @param connectionId - The connection.
 * @returns Resolves once removed.
 * @throws ApiRequestError: 404 `not_found`, 409 `environment_managed`.
 */
export function removeSourceControlConnection(connectionId: string): Promise<void> {
  return apiVoid('DELETE', sourceControlConnectionPath(connectionId));
}

/**
 * `POST /api/source-control/github/manifest`: starts creating a GitHub App.
 *
 * @param request - The GitHub, the account and the App's name.
 * @returns The manifest form to post to GitHub.
 * @throws ApiRequestError: 409 `encryption_key_missing` or `limit_reached`.
 */
export function startGitHubApp(request: StartGitHubAppRequest): Promise<GitHubManifestStart> {
  return apiJson('POST', GITHUB_APP_MANIFEST_PATH, GitHubManifestStartSchema, request);
}

/**
 * Path of the server's page that posts a started App's manifest to GitHub
 * (G1, decided 2026-12-13 after G0): the browser cannot post it from the
 * app, whose Content Security Policy keeps `form-action` to its own origin;
 * that page has its own policy, limited to the connection's GitHub.
 *
 * @remarks
 * Not in `@app/protocol` yet (this change is web only): move it there with
 * the route.
 */
export const GITHUB_APP_MANIFEST_FORM_PATH = `${GITHUB_APP_MANIFEST_PATH}/form`;

/**
 * Address of the server's page that posts a started App's manifest to
 * GitHub (`GET`, a top-level navigation).
 *
 * @param state - The flow's state, from `GitHubManifestStart`.
 * @returns `/api/source-control/github/manifest/form?state=…`.
 */
export function gitHubManifestFormUrl(state: string): string {
  return `${GITHUB_APP_MANIFEST_FORM_PATH}?${new URLSearchParams({ state }).toString()}`;
}

/**
 * `POST /api/source-control/gitlab/applications`: registers a GitLab OAuth
 * application. The secret is write-only: the caller sends it with this plain
 * call (never as mutation variables, which the query client keeps) and
 * drops it at once.
 *
 * @param request - Base URL, application ID, secret, name and opt-in.
 * @returns The new connection (`action_required`, `authorization_required`).
 * @throws ApiRequestError: 409 `already_connected`, `encryption_key_missing`
 *   or `limit_reached`; 400 for a body the server refuses.
 */
export function registerGitLab(request: RegisterGitLabRequest): Promise<SourceControlConnection> {
  return apiJson('POST', GITLAB_APPLICATIONS_PATH, SourceControlConnectionSchema, request);
}

/**
 * `POST /api/source-control/gitlab/:id/authorize`: starts an authorization.
 *
 * @param connectionId - The GitLab connection.
 * @returns Where to send the browser.
 * @throws ApiRequestError: 404 `not_found`, 409 `wrong_provider` or
 *   `limit_reached`.
 */
export function startGitLabAuthorization(connectionId: string): Promise<GitLabAuthorizationStart> {
  return apiJson('POST', gitLabAuthorizePath(connectionId), GitLabAuthorizationStartSchema);
}

/**
 * Reads the code of a refused source control request.
 *
 * @param error - Any thrown value.
 * @returns The `SourceControlApiError` code, or null.
 */
export function sourceControlErrorCode(error: unknown): SourceControlErrorCode | null {
  if (!(error instanceof ApiRequestError)) return null;
  const parsed = SourceControlApiErrorSchema.safeParse(error.body);
  return parsed.success ? parsed.data.code : null;
}

/**
 * Tells whether the server has no source control routes (a server from
 * before them): a 404 without a source control code, or a 501.
 *
 * @param error - Any thrown value.
 * @returns True when the routes are missing.
 */
export function isMissingRoute(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return error.status === 501 || (error.status === 404 && sourceControlErrorCode(error) === null);
}

/**
 * Tells whether the account may not manage source control.
 *
 * @param error - Any thrown value.
 * @returns True for a 403 (`admin_required`).
 */
export function isAdminRequired(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 403;
}

/** What the page says on a server without the source control routes. */
export const MISSING_ROUTES_TEXT = 'This server does not manage source control connections yet.';

/** What the page says to an account that is not an admin. */
export const ADMIN_REQUIRED_TEXT =
  'Only an admin can manage source control connections. Ask the admin of this server.';

/**
 * The message of a refused source control request.
 *
 * @param error - Any thrown value.
 * @returns What to show; the server's messages never quote a secret.
 */
export function sourceControlErrorText(error: unknown): string {
  if (isMissingRoute(error)) return MISSING_ROUTES_TEXT;
  switch (sourceControlErrorCode(error)) {
    case 'admin_required':
      return ADMIN_REQUIRED_TEXT;
    case 'not_found':
      return 'This connection no longer exists. Reload the page.';
    case 'encryption_key_missing':
      return `The server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store a connection. ${ENCRYPTION_KEY_FIX_TEXT}`;
    case 'already_connected':
      return `Already connected: ${errorMessage(error)}`;
    case 'environment_managed':
      return 'This connection comes from the ORCH_GITHUB_* variables of the server: change them to remove it.';
    case 'limit_reached':
      return `Limit reached: ${errorMessage(error)}`;
    case 'rate_limited':
      return 'The provider’s rate limit is reached. Try again in a few minutes.';
    case 'host_unavailable':
      return 'The provider did not answer. Try again in a moment.';
    default:
      return errorMessage(error);
  }
}

/**
 * How the page leaves for a provider. An object, so tests replace its
 * method (jsdom navigates nowhere).
 */
export const browserNavigation = {
  /**
   * Sends the browser to a page: the server's manifest form (GitHub),
   * GitLab's authorization, or an identity provider's sign-in (the login page).
   *
   * @param url - The page.
   */
  assign(url: string): void {
    window.location.assign(url);
  },
};
