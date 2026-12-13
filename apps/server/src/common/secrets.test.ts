import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config/config.js';
import { GITHUB_INSTALLATION_TOKEN_FORMAT } from '../github/github-installation-tokens.js';
import { randomToken, RUNNER_TOKEN_PREFIX } from './crypto.js';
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

describe('ServerSecrets: credentials known by their format', () => {
  // Synthetic, built here so that no line of this file looks like a token.
  const PREFIX = ['gh', 's_'].join('');
  /** The 40 character form: the prefix and 36 letters and digits. */
  const legacy = `${PREFIX}${'Ab3dE6'.repeat(6)}`;
  /** The form of today: the prefix, an App id and a JWT, about 520 characters. */
  const stateless = `${PREFIX}424242_${'eyJh-_bG'.repeat(5)}.${'cGF5bG9hZA'.repeat(12)}.${'c2lnbmF0dXJl_-'.repeat(25)}`;

  /** A registry that never saw a token issued, as a server that just started. */
  function restarted(): ServerSecrets {
    const registry = new ServerSecrets();
    registry.addFormat(GITHUB_INSTALLATION_TOKEN_FORMAT);
    return registry;
  }

  it('redacts a token it never registered, in both forms GitHub issues', () => {
    expect(legacy).toHaveLength(40);
    expect(stateless.length).toBeGreaterThan(500);
    const registry = restarted();
    for (const token of [legacy, stateless]) {
      expect(registry.redact(token)).toBe('[redacted]');
      expect(registry.redact(`password=${token}\n`)).toBe('password=[redacted]\n');
      expect(registry.redact(`https://x-access-token:${token}@github.example/a/b.git`)).toBe(
        'https://x-access-token:[redacted]@github.example/a/b.git',
      );
      // Inside text that was already serialised, as a log line is.
      expect(registry.redact(JSON.stringify({ output: `a ${token} b`, n: 1 }))).toBe(
        '{"output":"a [redacted] b","n":1}',
      );
      // The period ends the sentence, not the token.
      expect(registry.redact(`It printed ${token}. Then it stopped.`)).toBe(
        'It printed [redacted]. Then it stopped.',
      );
      expect(registry.redact(`${token} ${token}`)).toBe('[redacted] [redacted]');
    }
    // Without the format the same registry knows nothing: this is the gap.
    expect(new ServerSecrets().redact(`password=${legacy}`)).toBe(`password=${legacy}`);
  });

  it('leaves alone what only resembles a token', () => {
    const registry = restarted();
    for (const text of [
      `tokens start with ${PREFIX} and are long`,
      `${PREFIX}short`,
      `${PREFIX}${'a'.repeat(19)}`,
      'ghp and ghs are prefixes; see gh_s_ and GHS_ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      'a'.repeat(600),
      'eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiI0MjQyNDIifQ.c2lnbmF0dXJl',
      '',
    ]) {
      expect(registry.redact(text), text).toBe(text);
    }
    // From twenty characters after the prefix it is taken for one.
    expect(registry.redact(`${PREFIX}${'a'.repeat(20)}`)).toBe('[redacted]');
  });

  it('redacts by format in event payloads, with the care of the protocol for their shape', () => {
    const registry = restarted();
    expect(
      registry.redactEventPayload('tool.result', {
        turnId: 't1',
        toolCallId: 'call-1',
        status: 'completed',
        output: `password=${legacy}\nremote=${stateless}`,
        truncated: false,
        blobKey: null,
      }),
    ).toEqual({
      turnId: 't1',
      toolCallId: 'call-1',
      status: 'completed',
      output: 'password=[redacted]\nremote=[redacted]',
      truncated: false,
      blobKey: null,
    });
    // Arbitrary JSON is redacted in full, property names included.
    expect(
      registry.redactEventPayload('tool.call', {
        turnId: 't1',
        toolCallId: 'call-1',
        name: 'Bash',
        title: `push with ${legacy}`,
        kind: 'execute',
        input: { env: { [`T_${legacy}`]: [stateless, 7] } },
      }),
    ).toEqual({
      turnId: 't1',
      toolCallId: 'call-1',
      name: 'Bash',
      title: 'push with [redacted]',
      kind: 'execute',
      input: { env: { 'T_[redacted]': ['[redacted]', 7] } },
    });
    // What an agent asks a pull request with, cut back to the title's limit.
    const requested = registry.redactEventPayload('pull_request.requested', {
      requestId: 'pr-1',
      turnId: null,
      toolCallId: null,
      title: `${'x'.repeat(250)} ${legacy}`,
      body: `See ${stateless}`,
      draft: false,
    });
    expect(requested.title).toBe(`${'x'.repeat(250)} [reda`);
    expect(requested.body).toBe('See [redacted]');
    // An identifier is kept as it is, as for a registered value: it is a key.
    expect(registry.redactEventPayload('turn.started', { turnId: legacy })).toEqual({
      turnId: legacy,
    });
  });

  it('applies the formats with no value registered, and next to registered values', () => {
    // The protocol's redactor does nothing while it holds no value.
    const empty = restarted();
    expect(empty.redactDeep({ a: [legacy] })).toEqual({ a: ['[redacted]'] });
    expect(empty.redactEventPayload('assistant.delta', { turnId: 't1', text: legacy })).toEqual({
      turnId: 't1',
      text: '[redacted]',
    });

    let now = 0;
    const registry = new ServerSecrets(() => now);
    registry.add('synthetic-permanent-secret');
    registry.addExpiring('synthetic-hourly-token-9', new Date(HOUR));
    registry.addFormat(GITHUB_INSTALLATION_TOKEN_FORMAT);
    // Registering it again, as each provider start does, changes nothing.
    registry.addFormat(GITHUB_INSTALLATION_TOKEN_FORMAT);
    const text = `synthetic-permanent-secret synthetic-hourly-token-9 ${legacy}`;
    expect(registry.redact(text)).toBe('[redacted] [redacted] [redacted]');
    // A registered token of that format is redacted once, not twice.
    registry.addExpiring(stateless, new Date(HOUR));
    expect(registry.redact(`a ${stateless} b`)).toBe('a [redacted] b');
    // Values expire; the format does not.
    now = HOUR + EXPIRED_SECRET_RETENTION_MS + 1;
    expect(registry.redact(`${text} ${stateless}`)).toBe(
      '[redacted] synthetic-hourly-token-9 [redacted] [redacted]',
    );
  });

  it('redacts the beginning of a token at the end of a text that was cut', () => {
    const registry = restarted();
    expect(registry.redactPartialTail(`password=${legacy.slice(0, 9)}`)).toBe(
      'password=[redacted]',
    );
    expect(registry.redactPartialTail(`password=${PREFIX}`)).toBe('password=[redacted]');
    expect(registry.redactPartialTail(`remote ${stateless.slice(0, 300)}`)).toBe(
      'remote [redacted]',
    );
    expect(registry.redactPartialTail(`${legacy} then text`)).toBe('[redacted] then text');
    // Only at the very end, and only from the whole prefix.
    expect(registry.redactPartialTail(`${PREFIX}abc then text`)).toBe(`${PREFIX}abc then text`);
    expect(registry.redactPartialTail('ends with gh')).toBe('ends with gh');
  });

  it('stays fast on text made to look like many tokens', () => {
    const registry = restarted();
    const hostile = `${`${PREFIX}${'.'.repeat(2000)} `.repeat(2000)}${legacy}`;
    const started = performance.now();
    const redacted = registry.redact(hostile);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(redacted.endsWith(' [redacted]')).toBe(true);
    expect(redacted).not.toContain(legacy);
  });
});

describe('registerConfigSecrets: runner tokens', () => {
  beforeAll(() => {
    registerConfigSecrets(loadConfig({ ORCH_DATABASE_URL: 'postgres://x' }));
  });

  it('preserves identifiers containing the prefix or a longer suffix', () => {
    const identifiers = [
      'test_runner_reconnects_after_the_server_restarts_mid_turn',
      `${RUNNER_TOKEN_PREFIX}${'a'.repeat(44)}`,
    ];
    const output = identifiers.join('\n');
    expect(secrets.redact(output)).toBe(output);
  });

  it('preserves an identifier at the end of a truncated preview', () => {
    const previews = ['def test_runner_foo', `value=${RUNNER_TOKEN_PREFIX}${'a'.repeat(44)}`];
    expect(previews.map((preview) => secrets.redactPartialTail(preview))).toEqual(previews);
  });

  it('redacts delimited tokens and their partial tails by format', () => {
    const token = `${RUNNER_TOKEN_PREFIX}${randomToken()}`;
    expect(secrets.redact(token)).toBe('[redacted]');
    expect(secrets.redact(`token=${token} and "${token}"`)).toBe(
      'token=[redacted] and "[redacted]"',
    );
    expect(secrets.redactPartialTail(`token=${token.slice(0, -1)}`)).toBe('token=[redacted]');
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

describe('registerConfigSecrets: Redis and S3', () => {
  it('registers the Redis password and the S3 secret key', () => {
    registerConfigSecrets(
      loadConfig({
        ORCH_DATABASE_URL: 'postgres://x',
        ORCH_EVENT_BUS: 'redis',
        ORCH_REDIS_URL: 'redis://default:synthetic%2Fredis-password@redis:6379',
        ORCH_BLOB_STORE: 's3',
        ORCH_S3_BUCKET: 'b',
        ORCH_S3_ACCESS_KEY_ID: 'synthetic-key-id',
        ORCH_S3_SECRET_ACCESS_KEY: 'synthetic-s3-secret-access-key',
      }),
    );
    expect(secrets.redact('auth synthetic/redis-password')).toBe('auth [redacted]');
    expect(secrets.redact('key synthetic-s3-secret-access-key')).toBe('key [redacted]');
  });
});
