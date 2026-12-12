import { MeSchema, type LoginRequest, type Me } from '@app/protocol';
import { apiJson, apiVoid, type ResponseSchema } from '../../lib/http';
import { runLogoutCleanup } from './before-logout';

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
export function fetchMe(): Promise<Me> {
  return apiJson('GET', '/api/auth/me', MeSchema);
}

/**
 * `POST /api/auth/login`: logs in; the server sets an HTTP-only cookie.
 *
 * @param credentials - Email and password.
 * @returns The user.
 * @throws ApiRequestError with status 401 on bad credentials.
 */
export function login(credentials: LoginRequest): Promise<Me> {
  return apiJson('POST', '/api/auth/login', MeSchema, credentials);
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
