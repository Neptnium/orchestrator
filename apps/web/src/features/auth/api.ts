import { MeSchema, type LoginRequest, type Me } from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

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
export function logout(): Promise<void> {
  return apiVoid('POST', '/api/auth/logout');
}
