import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { readExternalSecretsConfig } from './external-secrets-config.js';
import {
  ExternalSecrets,
  EXTERNAL_SECRET_TTL_MS,
  type ScopedSecretReference,
} from './secrets-provider.js';
import { VaultSecretsProvider } from './vault-secrets-provider.js';

afterEach(() => {
  vi.useRealTimers();
});

it('caches valid values briefly by full reference and keeps failures retryable', async () => {
  vi.useFakeTimers();
  const first = randomUUID();
  const changed = randomUUID();
  const get = vi.fn().mockResolvedValue(first);
  const external = new ExternalSecrets({ aws: { get } });
  const a: ScopedSecretReference = {
    organizationId: randomUUID(),
    provider: 'aws',
    path: 'apps/build',
    key: 'main',
  };
  const b = { ...a, organizationId: randomUUID() };
  const signal = new AbortController().signal;
  try {
    expect(await external.get(a, signal)).toBe(first);
    expect(await external.get(a, signal)).toBe(first);
    expect(await external.get(b, signal)).toBe(first);
    expect(get).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(EXTERNAL_SECRET_TTL_MS);
    get.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(changed);
    await expect(external.get(a, signal)).rejects.toThrow('Unavailable');
    expect(await external.get(a, signal)).toBe(changed);
    expect(get).toHaveBeenCalledTimes(4);
  } finally {
    external.onModuleDestroy();
  }
});

it('sends a fixed Vault token directly and refuses redirects', async () => {
  const credential = randomUUID();
  const value = randomUUID();
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ data: { data: { field: value } } }));
  const provider = new VaultSecretsProvider(
    {
      address: 'https://vault.example.test',
      mount: 'apps',
      auth: credential,
    },
    request,
  );
  const organizationId = randomUUID();
  const signal = new AbortController().signal;
  await expect(
    provider.get({ organizationId, provider: 'vault', path: 'build', key: 'field' }, signal),
  ).resolves.toBe(value);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    `https://vault.example.test/v1/apps/data/${organizationId}/build`,
    { headers: { 'X-Vault-Token': credential }, signal, redirect: 'error' },
  );
});

it('enables AWS role credentials without keys and accepts a complete environment key pair', () => {
  const region = 'us-east-1';
  const env = { ORCH_AWS_SECRETS_REGION: region };
  const accessKeyId = randomUUID();
  const secretAccessKey = randomUUID();
  expect(readExternalSecretsConfig(env)).toEqual({ aws: { region }, vault: null });
  expect(
    readExternalSecretsConfig({
      ...env,
      AWS_ACCESS_KEY_ID: accessKeyId,
      AWS_SECRET_ACCESS_KEY: secretAccessKey,
    }).aws,
  ).toEqual({ region, credentials: { accessKeyId, secretAccessKey } });
  expect(() => readExternalSecretsConfig({ ...env, AWS_ACCESS_KEY_ID: accessKeyId })).toThrow(
    'AWS_SECRET_ACCESS_KEY',
  );
});
