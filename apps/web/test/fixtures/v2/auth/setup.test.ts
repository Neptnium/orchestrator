import { ApiErrorSchema, MeSchema } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { setupStatusSchema } from '../../../../src/features/auth/api';
import { account, mockApiResponse, updateMockScenario, type MockResponse } from '../index';
import { FIXTURE_SETUP_TOKEN } from './setup';

/**
 * Calls the mock's setup route while logged out.
 *
 * @param method - HTTP method.
 * @param setupNeeded - Whether the mocked server has no account yet.
 * @param body - Request body.
 * @returns The answer.
 */
function setup(method: string, setupNeeded: boolean, body?: unknown): MockResponse {
  return mockApiResponse(
    { method, pathname: '/api/setup', searchParams: new URLSearchParams(), body },
    { authenticated: false, setupNeeded },
  );
}

/**
 * Decodes a JSON answer.
 *
 * @param response - The answer.
 * @returns The body.
 */
function body(response: MockResponse): unknown {
  return JSON.parse(response.body) as unknown;
}

describe('first-run setup mock', () => {
  const input = { token: FIXTURE_SETUP_TOKEN, email: account.email, password: 'long-enough' };

  it('says whether setup is needed, logged out, and nothing else', () => {
    expect(setupStatusSchema.parse(body(setup('GET', false)))).toEqual({ needed: false });
    expect(body(setup('GET', true))).toEqual({ needed: true });
  });

  it('answers like the server: the admin, a wrong token, then closed for good', () => {
    const created = setup('POST', true, input);
    expect(MeSchema.parse(body(created))).toEqual(account);
    const wrong = setup('POST', true, { ...input, token: 'wrong' });
    expect(wrong.status).toBe(403);
    expect(ApiErrorSchema.parse(body(wrong)).message).toMatch(/^Invalid setup token\./);
    const done = setup('POST', false, input);
    expect(done.status).toBe(409);
    ApiErrorSchema.parse(body(done));
  });

  it('logs in and closes setup after a successful setup only', () => {
    const request = {
      method: 'POST',
      pathname: '/api/setup',
      searchParams: new URLSearchParams(),
      body: input,
    };
    const before = { authenticated: false, setupNeeded: true };
    expect(updateMockScenario(request, setup('POST', true, input), before)).toEqual({
      authenticated: true,
      setupNeeded: false,
    });
    expect(updateMockScenario(request, setup('POST', true, { token: 'x' }), before)).toEqual(
      before,
    );
  });
});
