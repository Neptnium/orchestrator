import { MeSchema } from '@app/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError, apiJson, apiVoid, errorMessage, isUnauthorized } from './http';

const ME = { id: '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f', email: 'admin@example.com' };

/**
 * Replaces `fetch` with a mock answering one response.
 *
 * @param response - Response to return, or an error to throw.
 * @returns The mock, to inspect calls.
 */
function mockFetch(response: Response | Error) {
  const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
    response instanceof Error ? Promise.reject(response) : Promise.resolve(response),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * Builds a JSON response.
 *
 * @param status - HTTP status.
 * @param body - Body, serialized as JSON.
 * @returns The response.
 */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Awaits a promise expected to reject with an ApiRequestError.
 *
 * @param promise - The promise.
 * @returns The error.
 */
async function rejection(promise: Promise<unknown>): Promise<ApiRequestError> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ApiRequestError);
  return error as ApiRequestError;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiJson', () => {
  it('sends GET with the cookie and validates the body', async () => {
    const fetchMock = mockFetch(json(200, ME));
    await expect(apiJson('GET', '/api/auth/me', MeSchema)).resolves.toEqual(ME);
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe('/api/auth/me');
    expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin' });
    expect(init?.body).toBeUndefined();
  });

  it('sends JSON bodies with a JSON content type on mutating requests', async () => {
    const fetchMock = mockFetch(json(200, ME));
    await apiJson('POST', '/api/auth/login', MeSchema, { email: 'a@b.c', password: 'x' });
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' });
    expect(init.body).toBe('{"email":"a@b.c","password":"x"}');
  });

  it('uses the message of an API error body', async () => {
    mockFetch(json(401, { statusCode: 401, error: 'Unauthorized', message: 'Bad credentials' }));
    const error = await rejection(apiJson('GET', '/api/auth/me', MeSchema));
    expect(error.status).toBe(401);
    expect(error.message).toBe('Bad credentials');
    expect(isUnauthorized(error)).toBe(true);
  });

  it('joins a list of validation messages', async () => {
    mockFetch(json(400, { statusCode: 400, error: 'Bad Request', message: ['a', 'b'] }));
    const error = await rejection(apiJson('POST', '/api/sessions', MeSchema, {}));
    expect(error.message).toBe('a; b');
    expect(isUnauthorized(error)).toBe(false);
  });

  it('falls back to the status when the error body is not JSON', async () => {
    mockFetch(new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }));
    const error = await rejection(apiJson('GET', '/api/sessions', MeSchema));
    expect(error.status).toBe(502);
    expect(error.message).toBe('502 Bad Gateway');
  });

  it('reports network failures with status 0', async () => {
    mockFetch(new TypeError('Failed to fetch'));
    const error = await rejection(apiJson('GET', '/api/sessions', MeSchema));
    expect(error.status).toBe(0);
    expect(error.message).toMatch(/Cannot reach the server/);
  });

  it('passes a signal to fetch and lets its cancellation through', async () => {
    const aborted = new DOMException('The request was aborted', 'AbortError');
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      init?.signal?.aborted === true ? Promise.reject(aborted) : Promise.resolve(json(200, ME)),
    );
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    await expect(
      apiJson('GET', '/api/auth/me', MeSchema, undefined, controller.signal),
    ).resolves.toEqual(ME);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    // A cancelled request is not a network failure.
    await expect(
      apiJson('GET', '/api/auth/me', MeSchema, undefined, controller.signal),
    ).rejects.toBe(aborted);
  });

  it('rejects a body that does not match the schema', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetch(json(200, { id: 'not-a-uuid' }));
    const error = await rejection(apiJson('GET', '/api/auth/me', MeSchema));
    expect(error.status).toBe(0);
    expect(error.message).toBe('Unexpected response from GET /api/auth/me');
  });

  it('rejects a body that is not JSON', async () => {
    mockFetch(new Response('ok', { status: 200 }));
    const error = await rejection(apiJson('GET', '/api/auth/me', MeSchema));
    expect(error.message).toBe('Invalid JSON from GET /api/auth/me');
  });
});

describe('apiVoid', () => {
  it('accepts 204 and sends an empty JSON object', async () => {
    const fetchMock = mockFetch(new Response(null, { status: 204 }));
    await expect(apiVoid('DELETE', '/api/sessions/x')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'DELETE', body: '{}' });
  });

  it('throws on failure', async () => {
    mockFetch(json(409, { statusCode: 409, error: 'Conflict', message: 'Session is running' }));
    const error = await rejection(apiVoid('DELETE', '/api/sessions/x'));
    expect(error).toMatchObject({ status: 409, message: 'Session is running' });
  });
});

describe('errorMessage', () => {
  it('returns the message of errors and a fallback otherwise', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('boom')).toBe('Something went wrong');
    expect(errorMessage(new Error(''))).toBe('Something went wrong');
  });
});
