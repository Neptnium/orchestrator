import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import {
  EXPIRED_SECRET_RETENTION_MS,
  registerConfigSecrets,
  secrets,
  ServerSecrets,
} from './secrets.js';

const HOUR = 60 * 60 * 1000;

describe('ServerSecrets', () => {
  it('redacts permanent secrets in text and in event payloads', () => {
    const registry = new ServerSecrets();
    registry.add('synthetic-permanent-secret');
    registry.add(null);
    registry.add(undefined);
    registry.add('short');
    expect(registry.redact('a synthetic-permanent-secret b short')).toBe('a [redacted] b short');
    expect(
      registry.redactEventPayload('assistant.delta', {
        turnId: 't1',
        text: 'it is synthetic-permanent-secret',
      }),
    ).toEqual({ turnId: 't1', text: 'it is [redacted]' });
  });

  it('offers the rest of the redactor: environment, nested values, partial tails', () => {
    let now = 0;
    const registry = new ServerSecrets(() => now);
    registry.addFromEnv({ GITHUB_TOKEN: 'synthetic-environment-token', HOME: '/home/someone' });
    registry.addExpiring('synthetic-hourly-token-9', new Date(HOUR));
    expect(registry.redact('synthetic-environment-token in /home/someone')).toBe(
      '[redacted] in /home/someone',
    );
    expect(
      registry.redactDeep({
        'synthetic-hourly-token-9': ['a synthetic-environment-token', 7, null],
      }),
    ).toEqual({ '[redacted]': ['a [redacted]', 7, null] });
    expect(registry.redactPartialTail('output: synthetic-hourly-tok')).toBe('output: [redacted]');

    now = HOUR + EXPIRED_SECRET_RETENTION_MS;
    expect(
      registry.redactDeep(['synthetic-hourly-token-9', 'synthetic-environment-token']),
    ).toEqual(['synthetic-hourly-token-9', '[redacted]']);
    expect(registry.redactPartialTail('output: synthetic-hourly-tok')).toBe(
      'output: synthetic-hourly-tok',
    );
  });

  it('redacts an expiring secret until one day after its expiry, then drops it', () => {
    let now = Date.UTC(2026, 11, 11, 22, 0, 0);
    const registry = new ServerSecrets(() => now);
    registry.add('synthetic-permanent-secret');
    registry.addExpiring('synthetic-hourly-token-1', new Date(now + HOUR));
    const text = 'synthetic-permanent-secret synthetic-hourly-token-1';
    expect(registry.redact(text)).toBe('[redacted] [redacted]');

    // Expired, but a late event may still quote it.
    now += HOUR + EXPIRED_SECRET_RETENTION_MS - 1;
    expect(registry.redact(text)).toBe('[redacted] [redacted]');
    expect(registry.redactEventPayload('assistant.delta', { turnId: 't1', text })).toEqual({
      turnId: 't1',
      text: '[redacted] [redacted]',
    });

    now += 1;
    expect(registry.redact(text)).toBe('[redacted] synthetic-hourly-token-1');
  });

  it('drops each expiring secret at its own time and keeps the others', () => {
    let now = 1_000_000;
    const registry = new ServerSecrets(() => now);
    registry.addExpiring('synthetic-hourly-token-1', new Date(now + HOUR));
    registry.addExpiring('synthetic-hourly-token-2', new Date(now + 2 * HOUR));
    const text = 'synthetic-hourly-token-1 synthetic-hourly-token-2';

    now += HOUR + EXPIRED_SECRET_RETENTION_MS;
    expect(registry.redact(text)).toBe('synthetic-hourly-token-1 [redacted]');
    // Registered again (the host can return a token that is still valid): kept for the later time.
    registry.addExpiring('synthetic-hourly-token-2', new Date(now + 3 * HOUR));
    registry.addExpiring('synthetic-hourly-token-2', new Date(now));
    now += HOUR;
    expect(registry.redact(text)).toBe('synthetic-hourly-token-1 [redacted]');
    now += 2 * HOUR + EXPIRED_SECRET_RETENTION_MS;
    expect(registry.redact(text)).toBe(text);
  });

  it('keeps a value that is both permanent and expiring', () => {
    let now = 0;
    const registry = new ServerSecrets(() => now);
    registry.add('synthetic-both-kinds');
    registry.addExpiring('synthetic-both-kinds', new Date(HOUR));
    now = 10 * EXPIRED_SECRET_RETENTION_MS;
    expect(registry.redact('synthetic-both-kinds')).toBe('[redacted]');
  });

  it('stays bounded when tokens are issued for a long time', () => {
    let now = 0;
    const registry = new ServerSecrets(() => now);
    const token = (index: number): string => `synthetic-rotating-token-${index}`;
    // Ten days of one token an hour.
    for (let index = 0; index < 240; index += 1) {
      registry.addExpiring(token(index), new Date(now + HOUR));
      now += HOUR;
      registry.redact('tick');
    }
    const all = Array.from({ length: 240 }, (_, index) => token(index)).join(' ');
    const kept = registry
      .redact(all)
      .split(' ')
      .filter((part) => part === '[redacted]').length;
    // The last day's tokens and the one still valid, not all 240.
    expect(kept).toBeGreaterThanOrEqual(24);
    expect(kept).toBeLessThanOrEqual(26);
  });
});

describe('registerConfigSecrets: git host', () => {
  it('registers the App private key, in any layout, and the webhook secret', () => {
    // Generated for this run: no key is ever committed, not even a test one.
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs1', format: 'pem' })
      .toString();
    const config = loadConfig({
      ORCH_DATABASE_URL: 'postgres://x',
      ORCH_ADMIN_EMAIL: 'admin@example.com',
      ORCH_ADMIN_PASSWORD: 'synthetic-admin-password',
      ORCH_GITHUB_APP_ID: '424242',
      ORCH_GITHUB_APP_PRIVATE_KEY: pem,
      ORCH_GITHUB_WEBHOOK_SECRET: 'synthetic-webhook-secret-for-tests',
    });
    registerConfigSecrets(config);

    const body = pem.split('\n').filter((line) => line !== '' && !line.startsWith('-----'));
    const leaks = [
      pem,
      pem.trim(),
      JSON.stringify({ key: pem }),
      pem.replaceAll('\n', '\\n'),
      body.join(''),
      body.slice(3, 6).join('\n'),
      `prefix ${body[5] ?? ''} suffix`,
    ];
    for (const leak of leaks) {
      const redacted = secrets.redact(leak);
      expect(redacted).toContain('[redacted]');
      for (const line of body.filter((part) => part.length >= 8)) {
        expect(redacted).not.toContain(line);
      }
    }
    expect(secrets.redact('hook synthetic-webhook-secret-for-tests')).toBe('hook [redacted]');
  });
});

describe('registerConfigSecrets: environment keys', () => {
  it('registers the current and former environment keys as configured', () => {
    const current = randomBytes(32).toString('base64');
    const former = randomBytes(32).toString('base64');
    registerConfigSecrets(
      loadConfig({
        ORCH_DATABASE_URL: 'postgres://x',
        ORCH_ENVIRONMENT_KEY: current,
        ORCH_ENVIRONMENT_PREVIOUS_KEYS: ` ${former} `,
      }),
    );
    expect(secrets.redact(`key ${current} and ${former}`)).toBe('key [redacted] and [redacted]');
  });
});
