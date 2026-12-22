import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_SLUG, MAX_BROWSER_FRAME_RATE } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { LARGEST_BROWSER_FRAME_BYTES } from '../browser/frame-rate-limiter.js';
import { DEFAULT_GITHUB_API_URL, loadConfig, retiredAgentHostVariables } from './config.js';
import { legacyVariableDefault, REFUSED_MESSAGE, startUpRefusals } from './legacy-environment.js';
import { HARDENED_UNGUARDED_MESSAGE, startUpNotices } from './start-up-notices.js';

const base = {
  ORCH_DATABASE_URL: 'postgres://x',
  ORCH_ADMIN_EMAIL: 'Admin@Example.com',
  ORCH_ADMIN_PASSWORD: 'long-enough',
};

describe('config', () => {
  it('ignores the variables of the removed agent host mode, even invalid ones, and names them', () => {
    const retired = {
      ORCH_AGENT_EXECUTION_MODE: 'agent_host',
      ORCH_AGENT_HOST_TOKEN: 'short',
      ORCH_AGENT_HOST_EXPERIMENTAL_CLAUDE: 'not-a-boolean',
      ORCH_AGENT_HOST_URL: 'wss://server.example.com/api/runner/agent-host',
    };
    expect(() => loadConfig({ ...base, ...retired })).not.toThrow();
    expect(retiredAgentHostVariables({ ...base, ...retired })).toEqual([
      'ORCH_AGENT_EXECUTION_MODE',
      'ORCH_AGENT_HOST_EXPERIMENTAL_CLAUDE',
      'ORCH_AGENT_HOST_TOKEN',
      'ORCH_AGENT_HOST_URL',
    ]);
    expect(retiredAgentHostVariables({ ...base, ORCH_AGENT_EXECUTION_MODES: 'x' })).toEqual([]);
    expect(retiredAgentHostVariables(base)).toEqual([]);
  });

  it('enables the fake agent in development and allows deployments to override the default', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).fakeAgentEnabled).toBe(true);
    expect(loadConfig({ ...base, NODE_ENV: 'production' }).fakeAgentEnabled).toBe(false);
    expect(
      loadConfig({ ...base, NODE_ENV: 'production', ORCH_FAKE_AGENT_ENABLED: 'true' })
        .fakeAgentEnabled,
    ).toBe(true);
    expect(
      loadConfig({ ...base, NODE_ENV: 'development', ORCH_FAKE_AGENT_ENABLED: 'false' })
        .fakeAgentEnabled,
    ).toBe(false);
    // Compose passes the variable as the .env wrote it: an empty line means not set.
    expect(
      loadConfig({ ...base, NODE_ENV: 'production', ORCH_FAKE_AGENT_ENABLED: '' }).fakeAgentEnabled,
    ).toBe(false);
  });

  it('applies defaults and normalises the admin email', () => {
    const config = loadConfig(base);
    expect(config.listenPort).toBe(3000);
    expect(config.sandbox.provider).toBe('docker');
    expect(config.sandbox.profile).toBe('standard');
    expect(config.sandbox.runnerServerUrl).toBe('wss://server:3443');
    expect(config.sandbox.runnerTls).toEqual({ port: 3443, required: true, externalCa: null });
    expect(config.admin?.email).toBe('admin@example.com');
    expect(config.sandbox.memoryBytes).toBe(2048 * 1024 * 1024);
    expect(config.sandbox.runnerEnv).toEqual({
      ORCH_LOG_LEVEL: 'info',
      ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '30',
      ORCH_RUNNER_CHUNK_MAX_BYTES: String(32 * 1024 ** 2),
      ORCH_RUNNER_EVENT_LOG_MAX_BYTES: String(256 * 1024 ** 2),
    });
  });

  it('configures Kubernetes separately from the Docker network', () => {
    const { sandbox } = loadConfig({
      ...base,
      ORCH_SANDBOX_PROVIDER: 'kubernetes',
      ORCH_KUBERNETES_NAMESPACE: 'sandbox-jobs',
      ORCH_KUBERNETES_KUBECONFIG: '/etc/kube/config',
      ORCH_KUBERNETES_EGRESS_CIDRS: '192.0.2.0/24, 2001:db8::/32',
      ORCH_KUBERNETES_STORAGE_CLASS: 'sandbox-storage',
      ORCH_KUBERNETES_VOLUME_MIB: '4096',
    });
    expect(sandbox.provider).toBe('kubernetes');
    expect(sandbox.runnerEnv.ORCH_SANDBOX_ORPHAN_STOP_MINUTES).toBe('0');
    expect(sandbox.kubernetes).toMatchObject({
      namespace: 'sandbox-jobs',
      serverNamespace: 'sandbox-jobs',
      serverPort: 3443,
      kubeconfigPath: '/etc/kube/config',
      egressCidrs: ['192.0.2.0/24', '2001:db8::/32'],
      storageClass: 'sandbox-storage',
      volumeMiB: 4096,
    });
  });

  it.each([
    ['docker', '0'],
    ['kubernetes', '15'],
  ])('passes the configured orphan stop timeout to %s runners', (provider, minutes) => {
    const { sandbox } = loadConfig({
      ...base,
      ORCH_SANDBOX_PROVIDER: provider,
      ORCH_SANDBOX_ORPHAN_STOP_MINUTES: minutes,
    });
    expect(sandbox.runnerEnv.ORCH_SANDBOX_ORPHAN_STOP_MINUTES).toBe(minutes);
  });

  it('refuses a runner connect timeout longer than the orphan stop deadline', () => {
    // A Docker runner without a server suspends its sandbox after 30 minutes.
    expect(() => loadConfig({ ...base, ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS: '1801' })).toThrow(
      /ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS must be at most 1800/,
    );
    expect(
      loadConfig({ ...base, ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS: '1800' }).sandbox
        .runnerConnectTimeoutSeconds,
    ).toBe(1800);
    // Kubernetes pods are not suspended by their runner: nothing to compare with.
    expect(
      loadConfig({
        ...base,
        ORCH_SANDBOX_PROVIDER: 'kubernetes',
        ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS: '3600',
      }).sandbox.runnerEnv.ORCH_SANDBOX_ORPHAN_STOP_MINUTES,
    ).toBe('0');
    // The deprecated variable still applies, and the error names the variable that stays.
    const env = { ...base, ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS: '240' };
    expect(() => loadConfig({ ...env, ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '3.5' })).toThrow(
      /ORCH_RUNNER_CONNECT_TIMEOUT_SECONDS must be at most 210/,
    );
    expect(
      loadConfig({ ...env, ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '4' }).sandbox.runnerEnv
        .ORCH_SANDBOX_ORPHAN_STOP_MINUTES,
    ).toBe('4');
  });

  it('starts when hardened Kubernetes sandboxes lack their kubelet PID limit, and says none can start', () => {
    // The isolation is a setting now: this combination no longer stops the
    // server. Nothing runs unguarded (the provider refuses each hardened pod
    // without the limit, kubernetes-sandbox-provider.test.ts, and Settings ›
    // Sandboxes refuses to save it, sandbox-settings.test.ts); the start
    // says so as an error while the environment still decides the isolation.
    const hardened = {
      ...base,
      ORCH_SANDBOX_PROVIDER: 'kubernetes',
      ORCH_SANDBOX_PROFILE: 'hardened',
      ORCH_KUBERNETES_USER_NAMESPACES: 'true',
    };
    const unguarded = [
      {
        level: 'error',
        message: HARDENED_UNGUARDED_MESSAGE,
        fields: {
          variables: [
            { variable: 'ORCH_SANDBOX_PROFILE', page: 'Settings › Sandboxes › Isolation' },
            { variable: 'ORCH_SANDBOX_PIDS_LIMIT', page: 'Settings › Sandboxes › Size' },
          ],
        },
      },
    ];
    for (const env of [hardened, { ...hardened, ORCH_KUBERNETES_POD_PIDS_LIMIT: '513' }]) {
      const config = loadConfig(env);
      expect(config.sandbox.profile).toBe('hardened');
      expect(startUpNotices(env, config, new Set())).toEqual(unguarded);
      // Once the Sandboxes area is imported its page decides, and checks the same.
      expect(startUpNotices(env, config, new Set(['sandboxes']))).toEqual([]);
    }
    const guarded = { ...hardened, ORCH_KUBERNETES_POD_PIDS_LIMIT: '512' };
    expect(loadConfig(guarded).sandbox).toMatchObject({
      profile: 'hardened',
      kubernetes: { userNamespaces: true, podPidsLimit: 512 },
    });
    expect(startUpNotices(guarded, loadConfig(guarded), new Set())).toEqual([]);
    // Docker's prerequisites are the engine's: the provider checks them at start.
    const docker = { ...base, ORCH_SANDBOX_PROFILE: 'hardened' };
    expect(startUpNotices(docker, loadConfig(docker), new Set())).toEqual([]);
  });

  it('refuses to start on a profile that is not valid, until the isolation was imported', () => {
    // Standard isolation could be weaker than what was meant, and hardened
    // isolation, once imported, would stop every later start on a host that
    // cannot run it, whatever the variable says by then. So nothing stands
    // in: the start is refused before anything is stored.
    const env = { ...base, ORCH_SANDBOX_PROFILE: 'hardend' };
    expect(loadConfig(env).sandbox.profile).toBe('standard');
    expect(startUpRefusals(env)).toEqual([
      'ORCH_SANDBOX_PROFILE: expected standard or hardened. ' +
        'Correct it, or remove it and set Settings › Sandboxes › Isolation in the app',
    ]);
    expect(startUpNotices(env, loadConfig(env), new Set())).toEqual([]);
    // Corrected or removed, the server starts.
    expect(startUpRefusals({ ...base, ORCH_SANDBOX_PROFILE: 'hardened' })).toEqual([]);
    expect(startUpRefusals(base)).toEqual([]);
    // Once the Sandboxes area was imported its page decides: the variable is ignored.
    expect(startUpRefusals(env, new Set(['sandboxes']))).toEqual([]);
    expect(
      startUpNotices(env, loadConfig(env), new Set(['sandboxes'])).map(({ level }) => level),
    ).toEqual(['warn']);
  });

  it('starts when the sandbox size variables no longer agree', () => {
    // An operator removed ORCH_SANDBOX_CPUS and ORCH_SANDBOX_MEMORY_MB (the
    // defaults apply: 2 vCPU, 2048 MiB) and left a smaller ceiling behind.
    const { sandbox } = loadConfig({
      ...base,
      ORCH_SANDBOX_RESOURCE_MAX: JSON.stringify({ cpus: 1, memoryBytes: 8 * 1024 ** 3 }),
    });
    // Each resource of the ceiling is at least the starting value, as
    // Settings › Sandboxes reads a stored ceiling.
    expect(sandbox.resourceMax).toEqual({ cpus: 2, memoryBytes: 8 * 1024 ** 3 });
    expect(loadConfig(base).sandbox.resourceMax).toEqual({
      cpus: 2,
      memoryBytes: 2048 * 1024 ** 2,
    });
    expect(loadConfig({ ...base, ORCH_SANDBOX_RESOURCE_MAX: '  ' }).sandbox.resourceMax).toEqual({
      cpus: 2,
      memoryBytes: 2048 * 1024 ** 2,
    });
    // A ceiling that is not one gives no ceiling above the starting size.
    for (const value of ['4', '{"cpus":4}', 'not json', '{"cpus":-1,"memoryBytes":1}']) {
      const env = { ...base, ORCH_SANDBOX_CPUS: '3', ORCH_SANDBOX_RESOURCE_MAX: value };
      expect(loadConfig(env).sandbox.resourceMax, value).toEqual({
        cpus: 3,
        memoryBytes: 2048 * 1024 ** 2,
      });
      expect(startUpNotices(env, loadConfig(env), new Set())[0]?.level, value).toBe('error');
    }
  });

  it('falls back to the safe side for the other sandbox variables that are not valid', () => {
    const env = {
      ...base,
      ORCH_SANDBOX_PROVIDER: 'kubernetes',
      // Kubernetes counts CPU in millicores.
      ORCH_SANDBOX_CPUS: '0.0001',
      ORCH_SANDBOX_MEMORY_MB: '1',
      ORCH_SANDBOX_PIDS_LIMIT: '4',
      ORCH_MAX_SANDBOXES: '0',
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '-1',
      ORCH_SANDBOX_ALLOWED_REGISTRIES: 'registry.example.com,not a registry!',
      ORCH_SANDBOX_DOCKERFILE_BUILDS: 'yes',
    };
    const { sandbox } = loadConfig(env);
    expect(sandbox).toMatchObject({
      cpus: 2,
      memoryBytes: 2048 * 1024 ** 2,
      pidsLimit: 512,
      maxActive: 5,
      idleStopMinutes: 0,
      dockerfileBuilds: false,
    });
    // No registry at all, rather than the part of the list that could be read.
    expect([...sandbox.allowedRegistries]).toEqual([]);
    const [refused, ...others] = startUpNotices(env, loadConfig(env), new Set());
    expect(others).toEqual([]);
    expect(refused?.level).toBe('error');
    expect(refused?.message).toBe(REFUSED_MESSAGE);
    expect(JSON.stringify(refused?.fields)).toContain('ORCH_SANDBOX_ALLOWED_REGISTRIES');
    expect(JSON.stringify(refused?.fields)).toContain('Settings › Sandboxes › Project images');
    // The same fraction of a CPU is a valid size with Docker.
    expect(loadConfig({ ...base, ORCH_SANDBOX_CPUS: '0.0001' }).sandbox.cpus).toBe(0.0001);
  });

  it('provisions a secure endpoint even when compatibility accepts plaintext runners', () => {
    const { sandbox } = loadConfig({
      ...base,
      ORCH_RUNNER_TLS_MODE: 'compatibility',
      ORCH_RUNNER_TLS_PORT: '9443',
    });
    expect(sandbox.runnerServerUrl).toBe('wss://server:9443');
    expect(sandbox.runnerTls?.required).toBe(false);
    expect(sandbox.kubernetes.serverPort).toBe(9443);
    expect(() => loadConfig({ ...base, ORCH_RUNNER_SERVER_URL: 'ws://server:3000' })).toThrow(
      /ORCH_RUNNER_SERVER_URL/,
    );
    expect(() => loadConfig({ ...base, ORCH_RUNNER_CA_CERT_FILE: '/run/ca.pem' })).toThrow(
      /ORCH_RUNNER_CA_KEY/,
    );
  });

  it.each([
    ['ORCH_KUBERNETES_NAMESPACE', 'invalid_namespace'],
    ['ORCH_KUBERNETES_EGRESS_CIDRS', '192.0.2.0/36'],
    ['ORCH_KUBERNETES_SERVER_PORT', '0'],
    ['ORCH_INSTANCE_ID', 'invalid-label-'],
  ])('rejects invalid Kubernetes configuration for %s', (key, value) => {
    expect(() =>
      loadConfig({ ...base, ORCH_SANDBOX_PROVIDER: 'kubernetes', [key]: value }),
    ).toThrow(new RegExp(key));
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

  it('normalizes exact HTTP host allowlist entries', () => {
    expect(
      loadConfig({
        ...base,
        ORCH_ALLOWED_HOSTS: 'APP.example.test., 192.0.2.10, [2001:0db8::a]',
      }).allowedHosts,
    ).toEqual(['app.example.test', '192.0.2.10', '[2001:db8::a]']);
    expect(loadConfig({ ...base, ORCH_ALLOWED_HOSTS: '' }).allowedHosts).toEqual([]);
  });

  it.each(['*.example.test', 'https://example.test', 'example.test:3000', '127.1'])(
    'rejects a non-host allowlist entry %s',
    (entry) => {
      expect(() => loadConfig({ ...base, ORCH_ALLOWED_HOSTS: entry })).toThrow(
        /ORCH_ALLOWED_HOSTS/,
      );
    },
  );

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
      ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '30',
      ORCH_RUNNER_CHUNK_MAX_BYTES: String(32 * 1024 ** 2),
      ORCH_RUNNER_EVENT_LOG_MAX_BYTES: String(256 * 1024 ** 2),
      ...deadlines,
    });
  });

  it('F14: leaves time to drain a runner before stopping its sandbox', () => {
    const detachBudgetMs =
      legacyVariableDefault('ORCH_AGENT_DETACH_GRACE_MS') +
      legacyVariableDefault('ORCH_AGENT_STOP_GRACE_MS');
    expect(detachBudgetMs).toBeLessThan(loadConfig(base).sandbox.stopTimeoutSeconds * 1000);
  });

  it('SEC-02: bounds inbound runner frames with built-in limits', () => {
    expect(loadConfig(base).runnerInbound).toEqual({
      connectionBytes: 16 * 1024 ** 2,
      connectionFrames: 1024,
      totalBytes: 128 * 1024 ** 2,
      totalFrames: 16_384,
    });
    // A value that is not valid no longer stops the server: the built-in limit applies.
    expect(
      loadConfig({ ...base, ORCH_RUNNER_INBOUND_TOTAL_FRAMES: '0' }).runnerInbound.totalFrames,
    ).toBe(16_384);
  });

  it('caps the rate of a browser stream with built-in limits', () => {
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
    // Below the largest valid frame, such a frame could never pass: the value is ignored.
    expect(
      loadConfig({
        ...base,
        ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND: '0',
        ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND: String(LARGEST_BROWSER_FRAME_BYTES - 1),
      }).browserRelay,
    ).toEqual({ framesPerSecond: 2 * MAX_BROWSER_FRAME_RATE, bytesPerSecond: 8 * 1024 ** 2 });
  });

  it('SEC-09: allows runner clocks 5 minutes ahead', () => {
    expect(loadConfig(base).runnerClockSkewSeconds).toBe(300);
    expect(
      loadConfig({ ...base, ORCH_RUNNER_CLOCK_SKEW_SECONDS: '30' }).runnerClockSkewSeconds,
    ).toBe(30);
    expect(
      loadConfig({ ...base, ORCH_RUNNER_CLOCK_SKEW_SECONDS: '0' }).runnerClockSkewSeconds,
    ).toBe(300);
  });

  it('SEC-09: keeps 10 usage accounts per user and driver', () => {
    expect(loadConfig(base).usage.maxAccountsPerDriver).toBe(10);
    expect(
      loadConfig({ ...base, ORCH_USAGE_ACCOUNTS_PER_DRIVER: '3' }).usage.maxAccountsPerDriver,
    ).toBe(3);
    expect(
      loadConfig({ ...base, ORCH_USAGE_ACCOUNTS_PER_DRIVER: '0' }).usage.maxAccountsPerDriver,
    ).toBe(10);
  });

  it('SEC-09: keeps 10 push subscriptions per user', () => {
    expect(loadConfig(base).push.maxSubscriptionsPerUser).toBe(10);
    expect(
      loadConfig({ ...base, ORCH_PUSH_SUBSCRIPTIONS_PER_USER: '2' }).push.maxSubscriptionsPerUser,
    ).toBe(2);
    expect(
      loadConfig({ ...base, ORCH_PUSH_SUBSCRIPTIONS_PER_USER: '0' }).push.maxSubscriptionsPerUser,
    ).toBe(10);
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

  /**
   * What is wrong with the GitHub App of an environment. The App is then
   * refused: not used, not imported, and never a reason to stop the server
   * (the connections live in Settings › Source control).
   */
  function problem(env: Record<string, string>): string {
    const config = loadConfig(env);
    expect(config.gitHost).toEqual({ provider: 'none' });
    expect(config.gitHostProblems.length).toBeGreaterThan(0);
    const message = config.gitHostProblems.join('; ');
    // Whatever is wrong, the key never appears in the message.
    for (const line of pem.split('\n').filter((part) => part.length > 20)) {
      expect(message).not.toContain(line);
    }
    return message;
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
        'ORCH_GITHUB_HOST: must be the host of repository URLs, ' +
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
      ).toBe('ORCH_GITHUB_APP_PRIVATE_KEY_FILE: cannot read the file (ENOENT)');
      expect(problem({ ...app, ORCH_GITHUB_APP_PRIVATE_KEY_FILE: file })).toContain(
        'set either this or ORCH_GITHUB_APP_PRIVATE_KEY_FILE, not both',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an incomplete GitHub App configuration', () => {
    expect(problem({ ...base, ORCH_GIT_HOST: 'github' })).toBe(
      'ORCH_GITHUB_APP_ID: required for the GitHub git host; ' +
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
      'ORCH_GITHUB_APP_PRIVATE_KEY: not an unencrypted PEM private key',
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
    expect(problem({ ...app, ORCH_GIT_HOST: 'gitlab' })).toBe(
      'ORCH_GIT_HOST: must be none or github',
    );
    // A valid App, or none at all, has nothing to report.
    expect(loadConfig(app).gitHostProblems).toEqual([]);
    expect(loadConfig(base).gitHostProblems).toEqual([]);
    expect(loadConfig({ ...app, ORCH_GIT_HOST: 'none' }).gitHostProblems).toEqual([]);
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

describe('config: observability', () => {
  const token = 'scrape-token-0123456789';

  it('serves no metrics and exports no traces by default', () => {
    const config = loadConfig(base);
    expect(config.metrics).toBeNull();
    expect(config.tracing).toBeNull();
    expect(
      loadConfig({ ...base, ORCH_METRICS_PORT: '', ORCH_METRICS_TOKEN: '' }).metrics,
    ).toBeNull();
  });

  it('serves metrics on the main listener with a token, and on a loopback listener', () => {
    expect(loadConfig({ ...base, ORCH_METRICS_TOKEN: token }).metrics).toEqual({
      token,
      listener: null,
    });
    expect(loadConfig({ ...base, ORCH_METRICS_PORT: '9464' }).metrics).toEqual({
      token: null,
      listener: { host: '127.0.0.1', port: 9464 },
    });
    expect(
      loadConfig({
        ...base,
        ORCH_METRICS_HOST: '0.0.0.0',
        ORCH_METRICS_PORT: '9464',
        ORCH_METRICS_TOKEN: token,
      }).metrics,
    ).toEqual({ token, listener: { host: '0.0.0.0', port: 9464 } });
  });

  it.each(['0.0.0.0', '::', '0:0::0', '::ffff:0.0.0.0', '::ffff:0:0', '0:0:0:0:0:ffff:0.0.0.0'])(
    'refuses a metrics listener on every interface (%s) without a token',
    (host) => {
      expect(() =>
        loadConfig({ ...base, ORCH_METRICS_HOST: host, ORCH_METRICS_PORT: '9464' }),
      ).toThrow(/ORCH_METRICS_HOST: listening on every interface needs ORCH_METRICS_TOKEN/);
    },
  );

  it('refuses a short token, a host name and a host without a port, never quoting the token', () => {
    let message = '';
    try {
      loadConfig({ ...base, ORCH_METRICS_TOKEN: 'short-secret' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/ORCH_METRICS_TOKEN: must have 16 characters or more/);
    expect(message).not.toContain('short-secret');
    expect(() =>
      loadConfig({ ...base, ORCH_METRICS_HOST: 'metrics.example', ORCH_METRICS_PORT: '9464' }),
    ).toThrow(/ORCH_METRICS_HOST: must be an IP address/);
    expect(() => loadConfig({ ...base, ORCH_METRICS_HOST: '127.0.0.1' })).toThrow(
      /ORCH_METRICS_HOST: set ORCH_METRICS_PORT too/,
    );
    expect(() => loadConfig({ ...base, ORCH_METRICS_TOKEN: 'a token with spaces!' })).toThrow(
      /ORCH_METRICS_TOKEN: must be printable ASCII/,
    );
  });

  it('exports traces once an endpoint is set, with the slug as the default service name', () => {
    const config = loadConfig({
      ...base,
      ORCH_TRACING_OTLP_ENDPOINT: 'http://collector:4318/v1/traces',
      ORCH_TRACING_OTLP_HEADERS: 'Authorization=Bearer%20abc123456789, x-tenant = team-1',
      ORCH_TRACING_SAMPLE_RATIO: '0.25',
    });
    expect(config.tracing).toEqual({
      endpoint: 'http://collector:4318/v1/traces',
      headers: { authorization: 'Bearer abc123456789', 'x-tenant': 'team-1' },
      sampleRatio: 0.25,
      serviceName: `${APP_SLUG}-server`,
    });
    expect(
      loadConfig({ ...base, ORCH_TRACING_OTLP_ENDPOINT: 'https://otel.example/v1/traces' }).tracing
        ?.sampleRatio,
    ).toBe(1);
  });

  it('refuses invalid tracing settings, never quoting a header value', () => {
    expect(() =>
      loadConfig({ ...base, ORCH_TRACING_OTLP_ENDPOINT: 'https://user:pw@otel.example/v1/traces' }),
    ).toThrow(/ORCH_TRACING_OTLP_ENDPOINT/);
    expect(() =>
      loadConfig({ ...base, ORCH_TRACING_OTLP_ENDPOINT: 'grpc://otel.example:4317' }),
    ).toThrow(/ORCH_TRACING_OTLP_ENDPOINT/);
    let message = '';
    try {
      loadConfig({
        ...base,
        ORCH_TRACING_OTLP_ENDPOINT: 'http://collector:4318/v1/traces',
        ORCH_TRACING_OTLP_HEADERS: 'secret-header-value-without-a-name',
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/ORCH_TRACING_OTLP_HEADERS/);
    expect(message).not.toContain('secret-header-value');
    expect(() =>
      loadConfig({
        ...base,
        ORCH_TRACING_OTLP_ENDPOINT: 'http://collector:4318/v1/traces',
        ORCH_TRACING_SAMPLE_RATIO: '1.5',
      }),
    ).toThrow(/ORCH_TRACING_SAMPLE_RATIO/);
    expect(() => loadConfig({ ...base, ORCH_TRACING_OTLP_HEADERS: 'a=b' })).toThrow(
      /ORCH_TRACING_OTLP_HEADERS: set ORCH_TRACING_OTLP_ENDPOINT too/,
    );
  });
});

describe('config: several servers', () => {
  it('keeps the single-server implementations by default', () => {
    const config = loadConfig(base);
    expect(config.eventBus).toEqual({ kind: 'memory' });
    expect(config.blob).toMatchObject({ store: 'local', s3: null });
    expect(config.internalUrl).toBeNull();
  });

  it.each([
    // [ORCH_EVENT_BUS, ORCH_REDIS_URL, bus, warns]
    [undefined, undefined, 'memory', false],
    [undefined, 'redis://r:6379', 'redis', false],
    ['', 'redis://r:6379', 'redis', false],
    ['redis', 'redis://r:6379', 'redis', false],
    ['memory', undefined, 'memory', false],
    ['memory', 'redis://r:6379', 'memory', true],
  ] as const)(
    'deduces the event bus: ORCH_EVENT_BUS=%s, ORCH_REDIS_URL=%s gives %s',
    (selector, url, kind, warns) => {
      const config = loadConfig({
        ...base,
        ...(selector === undefined ? {} : { ORCH_EVENT_BUS: selector }),
        ...(url === undefined ? {} : { ORCH_REDIS_URL: url }),
      });
      expect(config.eventBus.kind).toBe(kind);
      expect(config.selectorWarnings.eventBus !== null).toBe(warns);
      if (warns) expect(config.selectorWarnings.eventBus).not.toContain('r:6379');
      expect(config.sandbox.suspendOnShutdown).toBe(kind === 'memory' ? 'all' : 'none');
    },
  );

  it.each([
    // [ORCH_BLOB_STORE, ORCH_S3_BUCKET, store, warns]
    [undefined, undefined, 'local', false],
    [undefined, 'b', 's3', false],
    ['', 'b', 's3', false],
    ['s3', 'b', 's3', false],
    ['local', undefined, 'local', false],
    ['local', 'b', 'local', true],
  ] as const)(
    'deduces the blob store: ORCH_BLOB_STORE=%s, ORCH_S3_BUCKET=%s gives %s',
    (selector, bucket, store, warns) => {
      const config = loadConfig({
        ...base,
        ...(selector === undefined ? {} : { ORCH_BLOB_STORE: selector }),
        ...(bucket === undefined ? {} : { ORCH_S3_BUCKET: bucket }),
      });
      expect(config.blob.store).toBe(store);
      expect(config.blob.s3?.bucket ?? null).toBe(store === 's3' ? 'b' : null);
      expect(config.selectorWarnings.blobStore !== null).toBe(warns);
    },
  );

  it('still refuses an explicit Redis or S3 selector without its URL or bucket', () => {
    expect(() => loadConfig({ ...base, ORCH_EVENT_BUS: 'redis' })).toThrow(
      /ORCH_REDIS_URL: required with ORCH_EVENT_BUS=redis/,
    );
    expect(() => loadConfig({ ...base, ORCH_BLOB_STORE: 's3' })).toThrow(
      /ORCH_S3_BUCKET: required with ORCH_BLOB_STORE=s3/,
    );
    expect(loadConfig(base).selectorWarnings).toEqual({ eventBus: null, blobStore: null });
  });

  it('selects Redis, which needs a redis:// or rediss:// URL, never quoted in an error', () => {
    expect(
      loadConfig({ ...base, ORCH_EVENT_BUS: 'redis', ORCH_REDIS_URL: 'rediss://:pw@redis:6380/1' })
        .eventBus,
    ).toEqual({ kind: 'redis', url: 'rediss://:pw@redis:6380/1' });
    expect(() => loadConfig({ ...base, ORCH_EVENT_BUS: 'redis' })).toThrow(/ORCH_REDIS_URL/);
    expect(() => loadConfig({ ...base, ORCH_EVENT_BUS: 'redis', ORCH_REDIS_URL: '' })).toThrow(
      /ORCH_REDIS_URL: required/,
    );
    let message = '';
    try {
      loadConfig({ ...base, ORCH_EVENT_BUS: 'redis', ORCH_REDIS_URL: 'http://:hunter22@x' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/ORCH_REDIS_URL: must be a redis/);
    expect(message).not.toContain('hunter22');
    expect(() => loadConfig({ ...base, ORCH_EVENT_BUS: 'kafka' })).toThrow(/ORCH_EVENT_BUS/);
  });

  it('selects S3 with its defaults: AWS without an endpoint, path style with one', () => {
    expect(loadConfig({ ...base, ORCH_BLOB_STORE: 's3', ORCH_S3_BUCKET: 'b' }).blob.s3).toEqual({
      bucket: 'b',
      region: 'us-east-1',
      endpoint: null,
      accessKeyId: null,
      secretAccessKey: null,
      forcePathStyle: false,
      prefix: '',
    });
    expect(
      loadConfig({
        ...base,
        ORCH_BLOB_STORE: 's3',
        ORCH_S3_BUCKET: 'b',
        ORCH_S3_ENDPOINT: 'http://minio:9000/',
        ORCH_S3_REGION: 'auto',
        ORCH_S3_ACCESS_KEY_ID: 'id',
        ORCH_S3_SECRET_ACCESS_KEY: 'secret',
        ORCH_S3_PREFIX: 'orch/blobs/',
      }).blob.s3,
    ).toEqual({
      bucket: 'b',
      region: 'auto',
      endpoint: 'http://minio:9000',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      forcePathStyle: true,
      prefix: 'orch/blobs/',
    });
    expect(
      loadConfig({
        ...base,
        ORCH_BLOB_STORE: 's3',
        ORCH_S3_BUCKET: 'b',
        ORCH_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
        ORCH_S3_FORCE_PATH_STYLE: 'false',
      }).blob.s3?.forcePathStyle,
    ).toBe(false);
  });

  it('ignores the S3 settings with the local store, and lists every S3 problem otherwise', () => {
    expect(loadConfig({ ...base, ORCH_S3_ENDPOINT: 'not a url' }).blob.s3).toBeNull();
    let message = '';
    try {
      loadConfig({
        ...base,
        ORCH_BLOB_STORE: 's3',
        ORCH_S3_ENDPOINT: 'http://user:topsecret@minio:9000',
        ORCH_S3_SECRET_ACCESS_KEY: 'alone-secret',
        ORCH_S3_PREFIX: '/abs',
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/ORCH_S3_BUCKET/);
    expect(message).toMatch(/ORCH_S3_ENDPOINT/);
    expect(message).toMatch(/ORCH_S3_ACCESS_KEY_ID/);
    expect(message).toMatch(/ORCH_S3_PREFIX/);
    expect(message).not.toContain('topsecret');
    expect(message).not.toContain('alone-secret');
  });

  it('normalises the internal URL and refuses one with a path', () => {
    expect(loadConfig({ ...base, ORCH_INTERNAL_URL: 'http://Server-A:3000/' }).internalUrl).toBe(
      'http://server-a:3000',
    );
    expect(loadConfig({ ...base, ORCH_INTERNAL_URL: '' }).internalUrl).toBeNull();
    expect(() => loadConfig({ ...base, ORCH_INTERNAL_URL: 'http://a:3000/api' })).toThrow(
      /ORCH_INTERNAL_URL/,
    );
  });
});
