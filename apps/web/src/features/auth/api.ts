import {
  MeSchema,
  SSO_LOGIN_OPTIONS_PATH,
  SAML_AUTH_PATH,
  SsoLoginOptionsSchema,
  SsoStartSchema,
  ssoStartPath,
  type LoginRequest,
  type Me,
  type SsoLoginOptions,
  type SsoStart,
  type SsoStartRequest,
} from '@app/protocol';
import { apiJson, apiVoid, type ResponseSchema } from '../../lib/http';
import { runLogoutCleanup } from './before-logout';

const AccountSchema = MeSchema.extend({
  displayName: MeSchema.shape.email.nullish(),
  avatarUrl: MeSchema.shape.email.nullish(),
});

/** Authenticated account with optional profile details. */
export type Account = ReturnType<typeof AccountSchema.parse>;

/*
 * Auth routes of the REST API (see docs/protocol.md, "REST API"). Responses
 * are validated with the protocol schemas.
 */

/**
 * `GET /api/auth/me`: the logged-in user.
 *
 * @returns The user.
 * @throws ApiRequestError with status 401 when not logged in.
 */
export function fetchMe(): Promise<Account> {
  return apiJson('GET', '/api/auth/me', AccountSchema);
}

/**
 * `POST /api/auth/login`: logs in; the server sets an HTTP-only cookie.
 *
 * @param credentials - Email and password.
 * @returns The user.
 * @throws ApiRequestError with status 401 on bad credentials.
 */
export function login(credentials: LoginRequest): Promise<Account> {
  return apiJson('POST', '/api/auth/login', AccountSchema, credentials);
}

/**
 * `POST /api/auth/logout`: clears the session cookie.
 *
 * @returns Resolves once logged out.
 * @throws ApiRequestError when the request fails.
 */
export async function logout(): Promise<void> {
  await runLogoutCleanup();
  await apiVoid('POST', '/api/auth/logout');
}

/**
 * What `GET /api/setup` answers. Not in `@app/protocol`: only this feature
 * and the server's setup controller use it.
 */
export interface SetupStatus {
  /** True while no account exists: the setup page replaces the login page. */
  needed: boolean;
}

/** Validates a {@link SetupStatus}. */
export const setupStatusSchema: ResponseSchema<SetupStatus> = {
  parse(value) {
    if (typeof value === 'object' && value !== null && 'needed' in value) {
      const { needed } = value;
      if (typeof needed === 'boolean') return { needed };
    }
    throw new Error('Expected { needed: boolean }');
  },
};

/** Body of `POST /api/setup`. */
export interface SetupRequest {
  /** One-time setup token from the server logs. */
  token: string;
  /** Email of the first admin. */
  email: string;
  /** Password of the first admin. */
  password: string;
}

/**
 * `GET /api/setup`: whether the server still needs its first admin.
 *
 * @returns The setup status.
 * @throws ApiRequestError when the request fails.
 */
export function fetchSetupStatus(): Promise<SetupStatus> {
  return apiJson('GET', '/api/setup', setupStatusSchema);
}

/**
 * `POST /api/setup`: creates the first admin with the one-time token and
 * logs it in (the server sets the HTTP-only cookie, as for login).
 *
 * @param request - Token, email and password.
 * @returns The new admin.
 * @throws ApiRequestError with status 403 for a wrong or expired token, 400
 *   for a password the server refuses, 409 once an account exists, 429 when
 *   throttled.
 */
export function completeSetup(request: SetupRequest): Promise<Me> {
  return apiJson('POST', '/api/setup', MeSchema, request);
}

/**
 * `GET /api/auth/sso`: the identity providers the login page offers (public).
 *
 * @returns The providers, oldest first.
 * @throws ApiRequestError when the request fails (404 from a server without
 *   single sign-on).
 */
export function fetchSsoLoginOptions(): Promise<SsoLoginOptions> {
  return apiJson('GET', SSO_LOGIN_OPTIONS_PATH, SsoLoginOptionsSchema);
}

/**
 * `POST /api/auth/sso/:slug/start`: starts a sign-in. The server answers the
 * provider's authorization URL and sets a short-lived cookie that binds the
 * sign-in to this browser.
 *
 * @param slug - The provider's slug.
 * @param request - Where to go after the sign-in.
 * @param saml - Whether to start a SAML flow.
 * @returns Where to send the browser.
 * @throws ApiRequestError: 404 unknown provider, 429 too many sign-ins
 *   started, 502 provider unreachable, 409 the server cannot store the
 *   sign-in.
 */
export function startSsoLogin(
  slug: string,
  request: SsoStartRequest,
  saml = false,
): Promise<SsoStart> {
  const path = saml ? `${SAML_AUTH_PATH}/${encodeURIComponent(slug)}/start` : ssoStartPath(slug);
  return apiJson('POST', path, SsoStartSchema, request);
}
