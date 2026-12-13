import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { MAX_BROWSER_FRAME_RATE } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { LARGEST_BROWSER_FRAME_BYTES } from '../browser/frame-rate-limiter.js';
import { DEFAULT_GITHUB_API_URL, loadConfig } from './config.js';

const base = {
  ORCH_DATABASE_URL: 'postgres://x',
  ORCH_ADMIN_EMAIL: 'Admin@Example.com',
  ORCH_ADMIN_PASSWORD: 'long-enough',
};

describe('config', () => {
  it('applies defaults and normalises the admin email', () => {
    const config = loadConfig(base);
    expect(config.listenPort).toBe(3000);
    expect(config.admin?.email).toBe('admin@example.com');
    expect(config.sandbox.memoryBytes).toBe(2048 * 1024 * 1024);
    expect(config.sandbox.runnerEnv).toEqual({
      ORCH_LOG_LEVEL: 'info',
      ORCH_RUNNER_CHUNK_MAX_BYTES: String(32 * 1024 ** 2),
      ORCH_RUNNER_EVENT_LOG_MAX_BYTES: String(256 * 1024 ** 2),
    });
  });

  it('passes the fake speed to runners', () => {
    expect(loadConfig({ ...base, ORCH_FAKE_SPEED: '0.1' }).sandbox.runnerEnv.ORCH_FAKE_SPEED).toBe(
      '0.1',
    );
  });

  it('F16: normalises the public HTTP origin and allows the setting to be empty', () => {
    expect(loadConfig({ ...base, ORCH_PUBLIC_ORIGIN: 'https://APP.example:443/' })).toMatchObject({
      publicOrigin: 'https://app.example',
    });
    expect(loadConfig({ ...base, ORCH_PUBLIC_ORIGIN: '' })).toMatchObject({ publicOrigin: null });
  });

  it.each([
    'null',
    'ftp://app.example',
    'https://app.example/path',
    'https://app.example/?',
    'https://user@app.example',
    'https://app.example,https://other.example',
  ])('F16: rejects a public origin of %s', (origin) => {
    expect(() => loadConfig({ ...base, ORCH_PUBLIC_ORIGIN: origin })).toThrow(/ORCH_PUBLIC_ORIGIN/);
  });

  it('accepts a mixed list of proxy addresses and ranges', () => {
    const { trustedProxies } = loadConfig({
      ...base,
      ORCH_TRUSTED_PROXIES: '192.0.2.10, 2001:db8:20::/64',
    });
    expect(trustedProxies.check('192.0.2.10', 'ipv4')).toBe(true);
    expect(trustedProxies.check('192.0.2.11', 'ipv4')).toBe(false);
    expect(trustedProxies.check('2001:db8:20::7', 'ipv6')).toBe(true);
    expect(trustedProxies.check('2001:db8:21::7', 'ipv6')).toBe(false);
  });

  it.each(['proxy.example', '192.0.2.1/33', '2001:db8::1/129', '192.0.2.1,'])(
    'rejects a malformed trusted proxy entry in %s',
    (proxies) => {
      expect(() => loadConfig({ ...base, ORCH_TRUSTED_PROXIES: proxies })).toThrow(
        /ORCH_TRUSTED_PROXIES/,
      );
    },
  );

  it('F14: passes configured agent deadlines to sandbox runners', () => {
    const deadlines = {
      ORCH_AGENT_STARTUP_TIMEOUT_MS: '45000',
      ORCH_AGENT_CANCEL_GRACE_MS: '3500',
      ORCH_AGENT_DETACH_GRACE_MS: '1250',
      ORCH_AGENT_STOP_GRACE_MS: '4500',
    };
    expect(loadConfig({ ...base, ...deadlines }).sandbox.runnerEnv).toEqual({
      ORCH_LOG_LEVEL: 'info',
      ORCH_RUNNER_CHUNK_MAX_BYTES: String(32 * 1024 ** 2),
      ORCH_RUNNER_EVENT_LOG_MAX_BYTES: String(256 * 1024 ** 2),
      ...deadlines,
    });
  });

  it('F14: leaves time to drain a default Compose runner before stopping its sandbox', () => {
    const example = parseEnv(
      readFileSync(new URL('../../../../deploy/compose/.env.example', import.meta.url), 'utf8'),
    );
    const detachBudgetMs =
      Number(example.ORCH_AGENT_DETACH_GRACE_MS) + Number(example.ORCH_AGENT_STOP_GRACE_MS);
    expect(detachBudgetMs).toBeLessThan(loadConfig(base).sandbox.stopTimeoutSeconds * 1000);
  });

  it('SEC-02: bounds inbound runner frames by default, as the Compose example says', () => {
    const example = parseEnv(
      readFileSync(new URL('../../../../deploy/compose/.env.example', import.meta.url), 'utf8'),
    );
    expect(loadConfig(base).runnerInbound).toEqual({
      connectionBytes: Number(example.ORCH_RUNNER_INBOUND_CONNECTION_BYTES),
      connectionFrames: Number(example.ORCH_RUNNER_INBOUND_CONNECTION_FRAMES),
      totalBytes: Number(example.ORCH_RUNNER_INBOUND_TOTAL_BYTES),
      totalFrames: Number(example.ORCH_RUNNER_INBOUND_TOTAL_FRAMES),
    });
    expect(loadConfig(base).runnerInbound.connectionBytes).toBe(16 * 1024 ** 2);
    expect(() => loadConfig({ ...base, ORCH_RUNNER_INBOUND_TOTAL_FRAMES: '0' })).toThrow(
      /ORCH_RUNNER_INBOUND_TOTAL_FRAMES/,
    );
  });

  it('caps the rate of a browser stream by default, as the Compose example says', () => {
    const example = parseEnv(
      readFileSync(new URL('../../../../deploy/compose/.env.example', import.meta.url), 'utf8'),
    );
    expect(loadConfig(base).browserRelay).toEqual({
      framesPerSecond: Number(example.ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND),
      bytesPerSecond: Number(example.ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND),
    });
    expect(loadConfig(base).browserRelay).toEqual({
      framesPerSecond: 2 * MAX_BROWSER_FRAME_RATE,
      bytesPerSecond: 8 * 1024 ** 2,
    });
    expect(
      loadConfig({
        ...base,
        ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND: '5',
        ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND: String(LARGEST_BROWSER_FRAME_BYTES),
      }).browserRelay,
    ).toEqual({ framesPerSecond: 5, bytesPerSecond: LARGEST_BROWSER_FRAME_BYTES });
    expect(() => loadConfig({ ...base, ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND: '0' })).toThrow(
      /ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND/,
    );
    // Below the largest valid frame, such a frame could never pass.
    expect(() =>
      loadConfig({
        ...base,
        ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND: String(LARGEST_BROWSER_FRAME_BYTES - 1),
      }),
    ).toThrow(/ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND/);
  });

  it('SEC-09: allows runner clocks 5 minutes ahead by default, as the Compose example says', () => {
    const example = parseEnv(
      readFileSync(new URL('../../../../deploy/compose/.env.example', import.meta.url), 'utf8'),
    );
    expect(loadConfig(base).runnerClockSkewSeconds).toBe(300);
    expect(Number(example.ORCH_RUNNER_CLOCK_SKEW_SECONDS)).toBe(300);
    expect(
      loadConfig({ ...base, ORCH_RUNNER_CLOCK_SKEW_SECONDS: '30' }).runnerClockSkewSeconds,
    ).toBe(30);
    expect(() => loadConfig({ ...base, ORCH_RUNNER_CLOCK_SKEW_SECONDS: '0' })).toThrow(
      /ORCH_RUNNER_CLOCK_SKEW_SECONDS/,
    );
  });

  it('SEC-09: keeps 10 usage accounts per user and driver by default, as the Compose example says', () => {
    const example = parseEnv(
      readFileSync(new URL('../../../../deploy/compose/.env.example', import.meta.url), 'utf8'),
    );
    expect(loadConfig(base).usage.maxAccountsPerDriver).toBe(10);
    expect(Number(example.ORCH_USAGE_ACCOUNTS_PER_DRIVER)).toBe(10);
    expect(
      loadConfig({ ...base, ORCH_USAGE_ACCOUNTS_PER_DRIVER: '3' }).usage.maxAccountsPerDriver,
    ).toBe(3);
    expect(() => loadConfig({ ...base, ORCH_USAGE_ACCOUNTS_PER_DRIVER: '0' })).toThrow(
      /ORCH_USAGE_ACCOUNTS_PER_DRIVER/,
    );
  });

  it('SEC-09: keeps 10 push subscriptions per user by default, as the Compose example says', () => {
    const example = parseEnv(
      readFileSync(new URL('../../../../deploy/compose/.env.example', import.meta.url), 'utf8'),
    );
    expect(loadConfig(base).push.maxSubscriptionsPerUser).toBe(10);
    expect(Number(example.ORCH_PUSH_SUBSCRIPTIONS_PER_USER)).toBe(10);
    expect(
      loadConfig({ ...base, ORCH_PUSH_SUBSCRIPTIONS_PER_USER: '2' }).push.maxSubscriptionsPerUser,
    ).toBe(2);
    expect(() => loadConfig({ ...base, ORCH_PUSH_SUBSCRIPTIONS_PER_USER: '0' })).toThrow(
      /ORCH_PUSH_SUBSCRIPTIONS_PER_USER/,
    );
  });

  it('lists every invalid variable', () => {
    expect(() =>
      loadConfig({ ORCH_ADMIN_EMAIL: 'not-an-email', ORCH_ADMIN_PASSWORD: 'short' }),
    ).toThrow(/ORCH_DATABASE_URL.*ORCH_ADMIN_EMAIL.*ORCH_ADMIN_PASSWORD/);
  });

  it('leaves the admin to the first-run setup page when both admin variables are unset or empty', () => {
    const { ORCH_DATABASE_URL } = base;
    expect(loadConfig({ ORCH_DATABASE_URL }).admin).toBeNull();
    expect(
      loadConfig({ ORCH_DATABASE_URL, ORCH_ADMIN_EMAIL: '', ORCH_ADMIN_PASSWORD: '' }).admin,
    ).toBeNull();
  });

  it.each([
    ['ORCH_ADMIN_EMAIL', { ORCH_ADMIN_PASSWORD: 'long-enough' }],
    ['ORCH_ADMIN_PASSWORD', { ORCH_ADMIN_EMAIL: 'admin@example.com', ORCH_ADMIN_PASSWORD: '' }],
  ])('refuses one admin variable without the other (%s missing)', (missing, admin) => {
    expect(() => loadConfig({ ORCH_DATABASE_URL: base.ORCH_DATABASE_URL, ...admin })).toThrow(
      new RegExp(`${missing}: set ORCH_ADMIN_EMAIL and ORCH_ADMIN_PASSWORD together`),
    );
  });
});

describe('config: git host', () => {
  // Generated for this run: no key is ever committed, not even a test one.
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs1', format: 'pem' })
    .toString();
  const app = { ...base, ORCH_GITHUB_APP_ID: '424242', ORCH_GITHUB_APP_PRIVATE_KEY: pem };

  function problem(env: Record<string, string>): string {
    try {
      loadConfig(env);
    } catch (error) {
      const message = (error as Error).message;
      // Whatever is wrong, the key never appears in the message.
      for (const line of pem.split('\n').filter((part) => part.length > 20)) {
        expect(message).not.toContain(line);
      }
      return message;
    }
    throw new Error('expected the configuration to be refused');
  }

  it('is not configured by default: the server needs no GitHub setting', () => {
    expect(loadConfig(base).gitHost).toEqual({ provider: 'none' });
  });

  it('treats empty variables as unset (compose passes NAME= for nothing)', () => {
    const config = loadConfig({
      ...base,
      ORCH_GIT_HOST: '',
      ORCH_GITHUB_APP_ID: '',
      ORCH_GITHUB_APP_PRIVATE_KEY: '',
      ORCH_GITHUB_APP_PRIVATE_KEY_FILE: '',
      ORCH_GITHUB_API_URL: '',
      ORCH_GITHUB_HOST: '',
      ORCH_GITHUB_WEBHOOK_SECRET: '',
    });
    expect(config.gitHost).toEqual({ provider: 'none' });
  });

  it('selects GitHub as soon as the App is configured', () => {
    expect(loadConfig(app).gitHost).toEqual({
      provider: 'github',
      github: {
        appId: '424242',
        privateKey: pem,
        apiUrl: DEFAULT_GITHUB_API_URL,
        host: 'github.com',
        webhookSecret: null,
      },
    });
    expect(DEFAULT_GITHUB_API_URL).toBe('https://api.github.com');
    expect(loadConfig({ ...app, ORCH_GIT_HOST: 'github' }).gitHost.provider).toBe('github');
  });

  it('takes the host of repository URLs from the API URL, unless it is set', () => {
    const hostOf = (env: Record<string, string>): string | undefined => {
      const { gitHost } = loadConfig({ ...app, ...env });
      return gitHost.provider === 'github' ? gitHost.github.host : undefined;
    };
    // github.com serves its API on another host; an Enterprise Server on its own.
    expect(hostOf({})).toBe('github.com');
    expect(hostOf({ ORCH_GITHUB_API_URL: 'https://ghe.example.com/api/v3/' })).toBe(
      'ghe.example.com',
    );
    expect(hostOf({ ORCH_GITHUB_API_URL: 'http://127.0.0.1:8080' })).toBe('127.0.0.1:8080');
    expect(
      hostOf({ ORCH_GITHUB_API_URL: 'http://127.0.0.1:8080', ORCH_GITHUB_HOST: 'Git.Example.com' }),
    ).toBe('git.example.com');
    expect(hostOf({ ORCH_GITHUB_HOST: 'git.example.com:8443' })).toBe('git.example.com:8443');

    for (const invalid of [
      'https://github.com',
      'github.com/acme',
      'user@github.com',
      'github.com:443',
      'git hub.com',
    ]) {
      expect(problem({ ...app, ORCH_GITHUB_HOST: invalid })).toBe(
        'Invalid configuration: ORCH_GITHUB_HOST: must be the host of repository URLs, ' +
          'for example github.com (no scheme, no path, no default port)',
      );
    }
    // Ignored, valid or not, when no git host is selected.
    expect(loadConfig({ ...base, ORCH_GITHUB_HOST: 'not a host' }).gitHost).toEqual({
      provider: 'none',
    });
  });

  it('ignores the GitHub settings when the git host is explicitly none', () => {
    expect(loadConfig({ ...app, ORCH_GIT_HOST: 'none' }).gitHost).toEqual({ provider: 'none' });
    expect(
      loadConfig({ ...base, ORCH_GIT_HOST: 'none', ORCH_GITHUB_APP_PRIVATE_KEY: 'not a key' })
        .gitHost,
    ).toEqual({ provider: 'none' });
  });

  it('ignores GitHub settings that would be refused, when the git host is none', () => {
    const invalid = {
      ORCH_GITHUB_APP_ID: 'a b/c',
      ORCH_GITHUB_APP_PRIVATE_KEY: 'not a key',
      ORCH_GITHUB_API_URL: 'nonsense',
      ORCH_GITHUB_WEBHOOK_SECRET: 'short',
    };
    expect(loadConfig({ ...base, ...invalid, ORCH_GIT_HOST: 'none' }).gitHost).toEqual({
      provider: 'none',
    });
    // The same settings are refused as soon as GitHub is selected.
    const message = problem({ ...base, ...invalid, ORCH_GIT_HOST: 'github' });
    for (const name of Object.keys(invalid)) expect(message).toContain(`${name}:`);
    expect(message).not.toContain('short');
    expect(message).not.toContain('a b/c');
    // A webhook secret alone does not select GitHub, so it is not checked either.
    expect(loadConfig({ ...base, ORCH_GITHUB_WEBHOOK_SECRET: 'short' }).gitHost).toEqual({
      provider: 'none',
    });
  });

  it('accepts a key on one line with literal \\n, a client id, and a webhook secret', () => {
    const config = loadConfig({
      ...base,
      ORCH_GITHUB_APP_ID: 'Iv23liSYNTHETICid',
      ORCH_GITHUB_APP_PRIVATE_KEY: pem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_WEBHOOK_SECRET: 'synthetic-webhook-secret',
    });
    expect(config.gitHost).toMatchObject({
      provider: 'github',
      github: {
        appId: 'Iv23liSYNTHETICid',
        privateKey: pem,
        webhookSecret: 'synthetic-webhook-secret',
      },
    });
  });

  it('reads the key from a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orch-key-'));
    try {
      const file = join(dir, 'app.pem');
      writeFileSync(file, pem.replaceAll('\n', '\r\n'), { mode: 0o600 });
      const config = loadConfig({
        ...base,
        ORCH_GITHUB_APP_ID: '424242',
        ORCH_GITHUB_APP_PRIVATE_KEY_FILE: file,
      });
      expect(config.gitHost).toMatchObject({ provider: 'github', github: { privateKey: pem } });

      expect(
        problem({
          ...base,
          ORCH_GITHUB_APP_ID: '424242',
          ORCH_GITHUB_APP_PRIVATE_KEY_FILE: join(dir, 'missing.pem'),
        }),
      ).toBe(
        'Invalid configuration: ORCH_GITHUB_APP_PRIVATE_KEY_FILE: cannot read the file (ENOENT)',
      );
      expect(problem({ ...app, ORCH_GITHUB_APP_PRIVATE_KEY_FILE: file })).toContain(
        'set either this or ORCH_GITHUB_APP_PRIVATE_KEY_FILE, not both',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an incomplete GitHub App configuration', () => {
    expect(problem({ ...base, ORCH_GIT_HOST: 'github' })).toBe(
      'Invalid configuration: ORCH_GITHUB_APP_ID: required for the GitHub git host; ' +
        'ORCH_GITHUB_APP_PRIVATE_KEY: required for the GitHub git host (or ORCH_GITHUB_APP_PRIVATE_KEY_FILE)',
    );
    expect(problem({ ...base, ORCH_GITHUB_APP_ID: '424242' })).toContain(
      'ORCH_GITHUB_APP_PRIVATE_KEY: required',
    );
    expect(problem({ ...base, ORCH_GITHUB_APP_PRIVATE_KEY: pem })).toContain(
      'ORCH_GITHUB_APP_ID: required',
    );
  });

  it('refuses a key that does not parse, without quoting it', () => {
    const lines = pem.split('\n');
    const damaged = [lines[0], 'AAAA', ...lines.slice(2)].join('\n');
    expect(problem({ ...app, ORCH_GITHUB_APP_PRIVATE_KEY: damaged })).toBe(
      'Invalid configuration: ORCH_GITHUB_APP_PRIVATE_KEY: not an unencrypted PEM private key',
    );
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(problem({ ...app, ORCH_GITHUB_APP_PRIVATE_KEY: ec })).toContain('not an RSA key');
  });

  it('normalises the API URL and refuses what is not an API base URL', () => {
    const url = (value: string): string => {
      const { gitHost } = loadConfig({ ...app, ORCH_GITHUB_API_URL: value });
      return gitHost.provider === 'github' ? gitHost.github.apiUrl : '';
    };
    expect(url('https://ghe.example.com/api/v3/')).toBe('https://ghe.example.com/api/v3');
    expect(url('https://api.github.com/')).toBe('https://api.github.com');
    expect(url('http://127.0.0.1:4010')).toBe('http://127.0.0.1:4010');
    for (const bad of [
      'api.github.com',
      'ftp://api.github.com',
      'https://user:synthetic-pass@api.github.com',
      'https://api.github.com/?token=x',
      'https://api.github.com/#x',
    ]) {
      const message = problem({ ...app, ORCH_GITHUB_API_URL: bad });
      expect(message).toContain('ORCH_GITHUB_API_URL: must be an http(s) URL');
      expect(message).not.toContain('synthetic-pass');
    }
  });

  it('refuses a weak webhook secret, an unknown host and a malformed App id', () => {
    const weak = problem({ ...app, ORCH_GITHUB_WEBHOOK_SECRET: 'short-secret' });
    expect(weak).toContain('ORCH_GITHUB_WEBHOOK_SECRET');
    expect(weak).not.toContain('short-secret');
    expect(problem({ ...app, ORCH_GIT_HOST: 'gitlab' })).toContain('ORCH_GIT_HOST');
    expect(problem({ ...app, ORCH_GITHUB_APP_ID: 'a b/c' })).toContain('ORCH_GITHUB_APP_ID');
  });
});

describe('config: environment keys', () => {
  it('has no key by default, and treats empty variables as unset', () => {
    expect(loadConfig(base).environmentKeys).toEqual({ current: null, previous: [], texts: [] });
    expect(
      loadConfig({ ...base, ORCH_ENVIRONMENT_KEY: '', ORCH_ENVIRONMENT_PREVIOUS_KEYS: '' })
        .environmentKeys.current,
    ).toBeNull();
  });

  it('reads the current and former keys', () => {
    const current = randomBytes(32).toString('base64');
    const former = randomBytes(32).toString('base64url');
    const keys = loadConfig({
      ...base,
      ORCH_ENVIRONMENT_KEY: current,
      ORCH_ENVIRONMENT_PREVIOUS_KEYS: former,
    }).environmentKeys;
    expect(keys.current?.id).toMatch(/^[0-9a-f]{16}$/);
    expect(keys.previous).toHaveLength(1);
    expect(keys.texts).toEqual([current, former]);
  });

  it('refuses a malformed key, naming the variable and never the key', () => {
    const short = randomBytes(16).toString('base64');
    expect(() => loadConfig({ ...base, ORCH_ENVIRONMENT_KEY: short })).toThrow(
      /^Invalid configuration: ORCH_ENVIRONMENT_KEY: /,
    );
    try {
      loadConfig({ ...base, ORCH_ENVIRONMENT_KEY: short });
    } catch (error) {
      expect((error as Error).message).not.toContain(short);
    }
    expect(() =>
      loadConfig({ ...base, ORCH_ENVIRONMENT_PREVIOUS_KEYS: randomBytes(32).toString('base64') }),
    ).toThrow(/ORCH_ENVIRONMENT_PREVIOUS_KEYS/);
  });
});
