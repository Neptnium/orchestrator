import { randomUUID } from 'node:crypto';
import { JWT } from 'google-auth-library';
import { afterEach, expect, it, vi } from 'vitest';
import { secrets } from '../common/secrets.js';
import { ModelProviderTransport } from './model-provider-transport.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([1_000_123_456, undefined])(
  'expires Vertex redaction with token expiry %s',
  async (expiry) => {
    const now = 1_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const token = `test-vertex-access-${randomUUID()}`;
    const client: { getAccessToken(): Promise<{ token?: string | null }> } = JWT.prototype;
    vi.spyOn(client, 'getAccessToken').mockImplementation(function (this: JWT) {
      this.credentials = { ...(expiry === undefined ? {} : { expiry_date: expiry }) };
      return Promise.resolve({ token });
    });
    const register = vi.spyOn(secrets, 'addExpiring');
    const permanent = vi.spyOn(secrets, 'add');
    const account = JSON.stringify({
      type: 'service_account',
      client_email: 'vertex@example.com',
      private_key: 'dummy-service-account-key',
    });

    expect(await new ModelProviderTransport().vertexToken(account)).toBe(token);
    expect(register).toHaveBeenCalledWith(token, new Date(expiry ?? now + 3_600_000));
    expect(permanent).not.toHaveBeenCalledWith(token);
  },
);
