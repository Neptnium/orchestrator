import {
  SSO_OPTIONS_PATH,
  SSO_PROVIDERS_PATH,
  SsoApiErrorSchema,
  SsoOptionsSchema,
  SsoProviderListSchema,
  SsoProviderSchema,
  ssoProviderPath,
  type CreateSsoProviderRequest,
  type SsoErrorCode,
  type SsoOptions,
  type SsoProvider,
  type SsoProviderList,
  type UpdateSsoProviderRequest,
} from '@app/protocol';
import { ApiRequestError, apiJson, apiVoid, errorMessage } from '../../lib/http';
import { ENCRYPTION_KEY_FIX_TEXT } from '../project-settings/encryption-key';

/*
 * Identity provider routes of the REST API (docs/protocol.md, "Single
 * sign-on", "Settings routes"), for admins. Responses are validated with the
 * protocol schemas, which refuse a provider carrying any field they do not
 * know (a client secret): such a response fails instead of being shown.
 */

/**
 * `GET /api/sso/options`: what the page needs before it adds a provider.
 *
 * @param signal - Cancels the request.
 * @returns The options.
 * @throws ApiRequestError: 403 for an account that is not an admin, 404
 *   from a server without the routes.
 */
export function fetchSsoOptions(signal?: AbortSignal): Promise<SsoOptions> {
  return apiJson('GET', SSO_OPTIONS_PATH, SsoOptionsSchema, undefined, signal);
}

/**
 * `GET /api/sso/providers`: every provider, oldest first.
 *
 * @param signal - Cancels the request.
 * @returns The providers.
 * @throws ApiRequestError as {@link fetchSsoOptions}.
 */
export function fetchSsoProviders(signal?: AbortSignal): Promise<SsoProviderList> {
  return apiJson('GET', SSO_PROVIDERS_PATH, SsoProviderListSchema, undefined, signal);
}

/**
 * `POST /api/sso/providers`: adds a provider; the server reads its discovery
 * document first. The client secret is write-only: the caller sends it with
 * this plain call (never as mutation variables, which the query client
 * keeps) and drops it at once.
 *
 * @param request - The provider.
 * @returns The new provider.
 * @throws ApiRequestError: 422 `discovery_failed`, 409 `already_exists`,
 *   `encryption_key_missing` or `limit_reached`, 400 for a body the server
 *   refuses.
 */
export function createSsoProvider(request: CreateSsoProviderRequest): Promise<SsoProvider> {
  return apiJson('POST', SSO_PROVIDERS_PATH, SsoProviderSchema, request);
}

/**
 * `PATCH /api/sso/providers/:id`: changes a provider (a new client secret
 * replaces the stored one; absent keeps it). Sent as a plain call, like
 * {@link createSsoProvider}.
 *
 * @param providerId - The provider.
 * @param request - The changes.
 * @returns The provider.
 * @throws ApiRequestError: 404 `not_found`, 409 `encryption_key_missing`.
 */
export function updateSsoProvider(
  providerId: string,
  request: UpdateSsoProviderRequest,
): Promise<SsoProvider> {
  return apiJson('PATCH', ssoProviderPath(providerId), SsoProviderSchema, request);
}

/**
 * `DELETE /api/sso/providers/:id`: removes a provider and its account links.
 *
 * @param providerId - The provider.
 * @returns Resolves once removed.
 * @throws ApiRequestError: 404 `not_found`.
 */
export function removeSsoProvider(providerId: string): Promise<void> {
  return apiVoid('DELETE', ssoProviderPath(providerId));
}

/**
 * Reads the code of a refused provider settings request.
 *
 * @param error - Any thrown value.
 * @returns The `SsoApiError` code, or null.
 */
export function ssoErrorCode(error: unknown): SsoErrorCode | null {
  if (!(error instanceof ApiRequestError)) return null;
  const parsed = SsoApiErrorSchema.safeParse(error.body);
  return parsed.success ? parsed.data.code : null;
}

/**
 * Tells whether the server has no single sign-on routes (a server from
 * before them): a 404 without a code, or a 501.
 *
 * @param error - Any thrown value.
 * @returns True when the routes are missing.
 */
export function isMissingSsoRoute(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return error.status === 501 || (error.status === 404 && ssoErrorCode(error) === null);
}

/**
 * Tells whether the account may not manage identity providers.
 *
 * @param error - Any thrown value.
 * @returns True for a 403 (`admin_required`).
 */
export function isSsoAdminRequired(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 403;
}

/** What the page says on a server without the single sign-on routes. */
export const MISSING_SSO_ROUTES_TEXT = 'This server does not offer single sign-on yet.';

/** What the page says to an account that is not an admin. */
export const SSO_ADMIN_REQUIRED_TEXT =
  'Only an admin can manage identity providers. Ask the admin of this server.';

/**
 * The message of a refused provider settings request.
 *
 * @param error - Any thrown value.
 * @returns What to show; the server's messages never quote a secret.
 */
export function ssoErrorText(error: unknown): string {
  if (isMissingSsoRoute(error)) return MISSING_SSO_ROUTES_TEXT;
  switch (ssoErrorCode(error)) {
    case 'admin_required':
      return SSO_ADMIN_REQUIRED_TEXT;
    case 'not_found':
      return 'This provider no longer exists. Reload the page.';
    case 'encryption_key_missing':
      return `The server has no encryption key (ORCH_ENVIRONMENT_KEY), so it cannot store a client secret. ${ENCRYPTION_KEY_FIX_TEXT}`;
    case 'discovery_failed':
      return `The issuer’s discovery document could not be used: ${errorMessage(error)}`;
    case 'already_exists':
      return `Already configured: ${errorMessage(error)}`;
    case 'limit_reached':
      return `Limit reached: ${errorMessage(error)}`;
    default:
      return errorMessage(error);
  }
}
