import { WEB_BUILD_HEADER } from '@app/protocol';
import { isNewVersionAvailable, noteServerBuild } from './web-build';

/**
 * Something that validates a decoded JSON body, such as a zod schema.
 *
 * @typeParam T - Validated type.
 */
export interface ResponseSchema<T> {
  /** Returns the validated value or throws. */
  parse(value: unknown): T;
}

/**
 * Error thrown by {@link apiJson} and {@link apiVoid}.
 *
 * @remarks
 * `status` is the HTTP status, or 0 when the server could not be reached or
 * answered something that is not the expected body.
 */
export class ApiRequestError extends Error {
  override readonly name = 'ApiRequestError';

  /**
   * Creates the error.
   *
   * @param message - Human-readable message, shown in the UI.
   * @param status - HTTP status, 0 for network or contract errors.
   * @param body - Decoded error body, for routes whose errors carry more than a
   *   message (the workspace routes' `code`); null when there was none.
   */
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown = null,
  ) {
    super(message);
  }
}

/** What a page shows instead of a response it cannot read, once a newer build is out. */
export const RELOAD_AFTER_UPDATE_MESSAGE = 'This page needs a reload after the update.';

/**
 * Tells whether an error is a response this tab could not read because the
 * server runs a newer build (see `lib/web-build.ts`).
 *
 * @param error - Any thrown value.
 * @returns True for the error {@link apiJson} throws in that case.
 */
export function needsReloadAfterUpdate(error: unknown): boolean {
  return error instanceof ApiRequestError && error.message === RELOAD_AFTER_UPDATE_MESSAGE;
}

/**
 * Tells whether an error means "not logged in".
 *
 * @param error - Any thrown value.
 * @returns True for an {@link ApiRequestError} with status 401.
 */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 401;
}

/**
 * Returns a message to show for any thrown value.
 *
 * @param error - Any thrown value.
 * @returns The error message, or a generic one.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Something went wrong';
}

/** HTTP methods the app uses. */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Extracts the message of an API error body (`{statusCode, error, message}`).
 *
 * @param body - Decoded body, of any shape.
 * @returns The message, or null when the body has none.
 */
function bodyMessage(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('message' in body)) return null;
  const { message } = body;
  if (typeof message === 'string' && message !== '') return message;
  // Some validation errors carry a list of messages.
  if (Array.isArray(message) && message.every((m) => typeof m === 'string')) {
    return message.join('; ');
  }
  return null;
}

/**
 * Sends a request to the API with the cookie, and turns failures into
 * {@link ApiRequestError}.
 *
 * @remarks
 * The web client sends JSON on every mutation, using `{}` for actions that
 * take no input. The server also accepts empty requests for those actions.
 *
 * @param method - HTTP method.
 * @param path - Path starting with `/api`.
 * @param body - JSON body for mutating requests.
 * @param signal - Cancels the request.
 * @returns The successful response.
 * @throws ApiRequestError when the request fails or the status is not 2xx;
 *   the signal's reason (an `AbortError`) when it was cancelled.
 */
async function send(
  method: HttpMethod,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  };
  if (method !== 'GET') {
    init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body ?? {});
  }
  return sendRequest(path, init);
}

async function sendRequest(path: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (init.signal?.aborted === true) throw error;
    throw new ApiRequestError('Cannot reach the server. Check your connection.', 0);
  }
  noteServerBuild(response.headers.get(WEB_BUILD_HEADER));
  if (response.ok) return response;
  let decoded: unknown = null;
  try {
    decoded = await response.json();
  } catch {
    // Not JSON (proxy error page, empty body): fall back to the status text.
  }
  const fallback = `${response.status} ${response.statusText}`.trim();
  throw new ApiRequestError(bodyMessage(decoded) ?? fallback, response.status, decoded);
}

/**
 * Sends a request and validates its JSON response.
 *
 * @param method - HTTP method.
 * @param path - Path starting with `/api`.
 * @param schema - Validator of the response body.
 * @param body - JSON body for mutating requests.
 * @param signal - Cancels the request.
 * @returns The validated body.
 * @throws ApiRequestError when the request fails, the status is not 2xx, or
 *   the body does not match the schema (status 0); the signal's reason when
 *   it was cancelled.
 */
export async function apiJson<T>(
  method: HttpMethod,
  path: string,
  schema: ResponseSchema<T>,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await send(method, path, body, signal);
  return decodeJson(response, method, path, schema);
}

/**
 * Sends raw bytes in a PUT and validates the JSON response.
 * @param path - Path starting with `/api`.
 * @param schema - Validator of the response body.
 * @param body - Bytes to upload.
 * @returns The validated response body.
 * @throws ApiRequestError on network, HTTP or response validation errors.
 */
export async function apiUploadJson<T>(
  path: string,
  schema: ResponseSchema<T>,
  body: Blob,
): Promise<T> {
  const response = await sendRequest(path, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'Content-Type': 'application/octet-stream' },
    body,
  });
  return decodeJson(response, 'PUT', path, schema);
}

async function decodeJson<T>(
  response: Response,
  method: HttpMethod,
  path: string,
  schema: ResponseSchema<T>,
): Promise<T> {
  let decoded: unknown;
  try {
    decoded = await response.json();
  } catch {
    throw new ApiRequestError(`Invalid JSON from ${method} ${path}`, 0);
  }
  try {
    return schema.parse(decoded);
  } catch (error) {
    console.error(`Response of ${method} ${path} does not match the protocol`, error);
    // After an upgrade the answer may have the new build's shape: say so,
    // instead of the contract error, only when another build is known.
    throw new ApiRequestError(
      isNewVersionAvailable()
        ? RELOAD_AFTER_UPDATE_MESSAGE
        : `Unexpected response from ${method} ${path}`,
      0,
    );
  }
}

/**
 * Sends a request whose response body is ignored (204 and similar).
 *
 * @param method - HTTP method.
 * @param path - Path starting with `/api`.
 * @param body - JSON body for mutating requests.
 * @throws ApiRequestError when the request fails or the status is not 2xx.
 */
export async function apiVoid(method: HttpMethod, path: string, body?: unknown): Promise<void> {
  await send(method, path, body);
}
