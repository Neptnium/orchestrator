import type { ApiError } from '@app/protocol';
import type { MockRequest, MockResponse } from './contracts.ts';

/**
 * A JSON answer.
 *
 * @param status - HTTP status.
 * @param value - Body, serialised as JSON.
 * @returns The response.
 */
export function json(status: number, value: unknown): MockResponse {
  return { status, contentType: 'application/json', body: JSON.stringify(value) };
}

/**
 * An error answer shaped like the server's (`ApiErrorSchema`).
 *
 * @param status - HTTP status.
 * @param reason - Reason phrase.
 * @param message - Message.
 * @returns The response.
 */
export function error(status: number, reason: string, message: string): MockResponse {
  const body: ApiError = { statusCode: status, error: reason, message };
  return json(status, body);
}

/**
 * Reads a request body as an object of unknown fields.
 *
 * @param body - Decoded JSON body.
 * @returns Its fields, or an empty object.
 */
export function fields(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

/**
 * The error returned when no registered endpoint matches.
 *
 * @param request - The unhandled request.
 * @returns A 404 response.
 */
export function noRoute({ method, pathname }: MockRequest): MockResponse {
  return error(404, 'Not Found', `No route ${method} ${pathname}`);
}

/**
 * Empty answer of a successful logout or deletion.
 *
 * @returns A 204 response.
 */
export function noContent(): MockResponse {
  return { status: 204, contentType: 'text/plain', body: '' };
}
