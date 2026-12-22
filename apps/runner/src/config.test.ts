import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_AGENT_DEADLINES, loadConfigFromEnv } from './config.js';
import { createLogger } from './log.js';

const valid = {
  ORCH_SERVER_URL: 'ws://server:3000',
  ORCH_SANDBOX_ID: '3b4f6a1d-0000-4000-8000-000000000001',
  ORCH_RUNNER_TOKEN: 'secret-token-value',
};

describe('loadConfigFromEnv', () => {
  it('applies defaults', () => {
    expect(loadConfigFromEnv(valid)).toEqual({
      serverUrl: 'ws://server:3000',
      sandboxId: valid.ORCH_SANDBOX_ID,
      runnerToken: valid.ORCH_RUNNER_TOKEN,
      dataDir: '/data',
      fakeSpeed: 1,
      logLevel: 'info',
      agentStartupTimeoutMs: 30_000,
      agentCancelGraceMs: 15_000,
      agentDetachGraceMs: 2000,
      agentStopGraceMs: 3000,
      eventLogMaxBytes: 256 * 1024 ** 2,
      chunkMaxBytes: 32 * 1024 ** 2,
      browser: { executable: null, noSandbox: false, idleCloseMs: 600_000 },
    });
  });

  it('reads the sandbox agent credential key and refuses anything else', () => {
    const key = generateKeyPairSync('x25519')
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    expect(loadConfigFromEnv({ ...valid, ORCH_AGENT_CREDENTIAL_KEY: key }).agentCredentialKey).toBe(
      key,
    );
    const ed25519 = generateKeyPairSync('ed25519')
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    for (const wrong of [ed25519, 'not-a-key']) {
      let error: unknown;
      try {
        loadConfigFromEnv({ ...valid, ORCH_AGENT_CREDENTIAL_KEY: wrong });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ConfigError);
      // The variable is named, its value never quoted.
      expect((error as ConfigError).message).toContain('ORCH_AGENT_CREDENTIAL_KEY');
      expect((error as ConfigError).message).not.toContain(wrong);
    }
  });

  it('fails closed for a provisioned CA with a plaintext URL or invalid PEM', () => {
    expect(() => loadConfigFromEnv({ ...valid, ORCH_RUNNER_CA_CERT: 'invalid' })).toThrow(
      /requires a wss:\/\/ or https:\/\/ ORCH_SERVER_URL/,
    );
    expect(() =>
      loadConfigFromEnv({
        ...valid,
        ORCH_SERVER_URL: 'wss://server:3443',
        ORCH_RUNNER_CA_CERT: 'invalid',
      }),
    ).toThrow(/must be a PEM CA certificate/);
  });

  it('agrees with the server on the agent deadlines', () => {
    // The deadlines are constants of the runner. The server keeps a copy, to
    // tell a value an operator had changed from a default written out, and
    // hands a runner any deadline its environment still sets. The two
    // packages share no module, so the server's copy is read from its source.
    const server = readFileSync(
      new URL('../../server/src/config/legacy-environment.ts', import.meta.url),
      'utf8',
    );
    const copy = (variable: string): number => {
      const declared = new RegExp(`${variable}: constant\\(([\\d_]+), deadlineMs\\)`).exec(server);
      expect(declared, variable).not.toBeNull();
      return Number(declared?.[1]?.replaceAll('_', ''));
    };
    const deadlines = {
      ORCH_AGENT_STARTUP_TIMEOUT_MS: copy('ORCH_AGENT_STARTUP_TIMEOUT_MS'),
      ORCH_AGENT_CANCEL_GRACE_MS: copy('ORCH_AGENT_CANCEL_GRACE_MS'),
      ORCH_AGENT_DETACH_GRACE_MS: copy('ORCH_AGENT_DETACH_GRACE_MS'),
      ORCH_AGENT_STOP_GRACE_MS: copy('ORCH_AGENT_STOP_GRACE_MS'),
    };
    expect(deadlines).toEqual({
      ORCH_AGENT_STARTUP_TIMEOUT_MS: DEFAULT_AGENT_DEADLINES.agentStartupTimeoutMs,
      ORCH_AGENT_CANCEL_GRACE_MS: DEFAULT_AGENT_DEADLINES.agentCancelGraceMs,
      ORCH_AGENT_DETACH_GRACE_MS: DEFAULT_AGENT_DEADLINES.agentDetachGraceMs,
      ORCH_AGENT_STOP_GRACE_MS: DEFAULT_AGENT_DEADLINES.agentStopGraceMs,
    });
    // An environment that writes the server's values out, as an env file of
    // the previous release did, gives the runner it has without them.
    const written = Object.fromEntries(
      Object.entries(deadlines).map(([name, value]) => [name, String(value)]),
    );
    expect(loadConfigFromEnv({ ...valid, ...written })).toEqual(loadConfigFromEnv(valid));
  });

  it('reads optional variables and maps http to ws', () => {
    const config = loadConfigFromEnv({
      ...valid,
      ORCH_SERVER_URL: 'https://example.com/prefix/',
      ORCH_DATA_DIR: '/tmp/x',
      ORCH_FAKE_SPEED: '0.02',
      ORCH_LOG_LEVEL: 'debug',
    });
    expect(config).toMatchObject({
      serverUrl: 'wss://example.com/prefix',
      dataDir: '/tmp/x',
      fakeSpeed: 0.02,
      logLevel: 'debug',
    });
  });

  it('F14: reads the agent startup, cancellation and process cleanup deadlines', () => {
    expect(
      loadConfigFromEnv({
        ...valid,
        ORCH_AGENT_STARTUP_TIMEOUT_MS: '10000',
        ORCH_AGENT_CANCEL_GRACE_MS: '500',
        ORCH_AGENT_DETACH_GRACE_MS: '750',
        ORCH_AGENT_STOP_GRACE_MS: '1000',
      }),
    ).toMatchObject({
      agentStartupTimeoutMs: 10000,
      agentCancelGraceMs: 500,
      agentDetachGraceMs: 750,
      agentStopGraceMs: 1000,
    });
  });

  it('lists every problem without echoing values', () => {
    let error: unknown;
    try {
      loadConfigFromEnv({
        ORCH_SERVER_URL: 'ftp://nope',
        ORCH_SANDBOX_ID: 'not-a-uuid',
        ORCH_FAKE_SPEED: '-1',
        ORCH_LOG_LEVEL: 'loud',
        ORCH_DATA_DIR: 'relative',
        ORCH_AGENT_STARTUP_TIMEOUT_MS: '0',
        ORCH_AGENT_CANCEL_GRACE_MS: '1.5',
        ORCH_AGENT_DETACH_GRACE_MS: '-1',
        ORCH_AGENT_STOP_GRACE_MS: '2147483648',
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const { problems, message } = error as ConfigError;
    expect(problems).toHaveLength(10);
    expect(message).toContain('ORCH_RUNNER_TOKEN is required');
    expect(message).not.toContain('ftp://nope');
    expect(message).not.toContain('not-a-uuid');
  });
});

describe('createLogger', () => {
  it('writes JSON lines at or above the level, with bindings', () => {
    const lines: string[] = [];
    const log = createLogger('info', (line) => lines.push(line)).child({ sessionId: 's-1' });
    log.debug('hidden');
    log.warn('shown', { error: new Error('boom') });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: 'warn',
      msg: 'shown',
      sessionId: 's-1',
      error: { name: 'Error', message: 'boom' },
    });
  });
});
