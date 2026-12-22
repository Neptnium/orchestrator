import {
  type InstallationSettingKey,
  type InstallationSettings,
  INSTALLATION_SETTING_KEYS,
  INSTALLATION_SETTINGS,
  defaultInstallationSettings,
  installationSettingDefinition,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config/config.js';
import { parseEgressAllowlist } from '../../egress/egress-allowlist.js';
import { INSTALLATION_SETTINGS_AREAS, environmentSettings } from './index.js';

const BASE = { ORCH_DATABASE_URL: 'postgres://unused', NODE_ENV: 'production' };

function settings(env: Record<string, string> = {}): InstallationSettings {
  return environmentSettings(loadConfig({ ...BASE, ...env }));
}

/** The settings that never had an environment variable (moved from the budgets and the policy). */
type WithoutVariable = {
  [
    Key in InstallationSettingKey
  ]: (typeof INSTALLATION_SETTINGS)[Key]['legacyVariable'] extends null ? Key : never;
}[InstallationSettingKey];

/** The settings an environment variable used to set. */
const VARIABLE_KEYS = INSTALLATION_SETTING_KEYS.filter(
  (key): key is Exclude<InstallationSettingKey, WithoutVariable> =>
    installationSettingDefinition(key).legacyVariable !== null,
);

/** One value per variable that is not its default, and the setting value it must give. */
const SAMPLES: {
  [Key in Exclude<InstallationSettingKey, WithoutVariable>]: [string, InstallationSettings[Key]];
} = {
  'signIn.sessionHours': ['12', 12],
  'sandboxes.defaultCpus': ['4', 4],
  'sandboxes.defaultMemoryBytes': ['4096', 4096 * 1024 ** 2],
  'sandboxes.resourceMax': [
    '{"cpus":8,"memoryBytes":17179869184}',
    { cpus: 8, memoryBytes: 17_179_869_184 },
  ],
  'sandboxes.pidsLimit': ['1024', 1024],
  'sandboxes.maxRunning': ['12', 12],
  'sandboxes.idleStopMinutes': ['30', 30],
  'sandboxes.isolation': ['hardened', 'hardened'],
  'sandboxes.imageRegistries': [
    'registry.example.com, docker.io',
    ['docker.io', 'registry.example.com'],
  ],
  'sandboxes.dockerfileBuilds': ['true', true],
  'network.allowedHosts': [
    'default, pkgs.example.com:8443',
    { builtIn: true, rules: [{ host: 'pkgs.example.com', wildcard: false, port: 8443 }] },
  ],
  'data.sessionHistoryBytes': ['1048576', 1_048_576],
  'data.sessionFileBytes': ['2097152', 2_097_152],
  'data.fileStoreBytes': ['3145728', 3_145_728],
  'data.attachmentBytesPerUser': ['4194304', 4_194_304],
  'data.attachmentRetentionHours': ['48', 48],
  'data.auditRetentionDays': ['90', 90],
  'data.usageRetentionDays': ['30', 30],
  'agents.gatewayOnly': ['true', true],
  'agents.anthropicBaseUrl': [
    'https://gateway.example.com/anthropic/',
    'https://gateway.example.com/anthropic',
  ],
  'agents.openaiBaseUrl': [
    'https://gateway.example.com/openai',
    'https://gateway.example.com/openai',
  ],
};

describe('settings the environment gives', () => {
  it('are the registry defaults when no variable is set', () => {
    expect(settings()).toEqual(defaultInstallationSettings());
  });

  it.each(VARIABLE_KEYS)('reads %s from its variable and nothing else', (key) => {
    const { legacyVariable, schema } = installationSettingDefinition(key);
    const [text, expected] = SAMPLES[key];
    const result = settings({ [legacyVariable ?? '']: text });
    expect(result).toEqual({ ...defaultInstallationSettings(), [key]: expected });
    expect(schema.safeParse(result[key]).success).toBe(true);
  });

  it('gives null for a ceiling equal to the starting size', () => {
    const env = { ORCH_SANDBOX_CPUS: '4', ORCH_SANDBOX_MEMORY_MB: '4096' };
    expect(settings(env)['sandboxes.resourceMax']).toBeNull();
    expect(
      settings({ ...env, ORCH_SANDBOX_RESOURCE_MAX: '{"cpus":4,"memoryBytes":4294967296}' })[
        'sandboxes.resourceMax'
      ],
    ).toBeNull();
  });
});

describe('values the configuration accepts', () => {
  // The import copies what the server runs with: a value `loadConfig`
  // accepts must never be refused by its setting, however large.
  const accepted = (env: Record<string, string>, key: InstallationSettingKey) =>
    installationSettingDefinition(key).schema.safeParse(settings(env)[key]).success;

  it('are accepted for a long list of allowed hosts', () => {
    const hosts = Array.from({ length: 1001 }, (_, index) => `h${String(index)}.example.com`);
    const env = { ORCH_EGRESS_ALLOWLIST: hosts.join(',') };
    expect(settings(env)['network.allowedHosts'].rules).toHaveLength(1001);
    expect(accepted(env, 'network.allowedHosts')).toBe(true);
  });

  it('are accepted for a rule that grows when its host is normalized', () => {
    // 260 characters as written, the parser's limit; IDNA turns `bücher`
    // into `xn--bcher-kva`, so the rule's canonical text has 261.
    const labels = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(47), 'bücher'];
    const env = { ORCH_EGRESS_ALLOWLIST: `default,*.${labels.join('.')}:65535` };
    expect(loadConfig({ ...BASE, ...env }).egress.allowlist.at(-1)).toMatchObject({
      wildcard: true,
      port: 65_535,
    });
    expect(accepted(env, 'network.allowedHosts')).toBe(true);
  });

  it('are accepted for a long list of registries', () => {
    const registries = Array.from({ length: 1001 }, (_, index) => `r${String(index)}.example.com`);
    const env = { ORCH_SANDBOX_ALLOWED_REGISTRIES: registries.join(',') };
    expect(settings(env)['sandboxes.imageRegistries']).toHaveLength(1001);
    expect(accepted(env, 'sandboxes.imageRegistries')).toBe(true);
  });

  it('are accepted for a long gateway address', () => {
    const url = `https://gateway.example.com/${'a'.repeat(3000)}`;
    expect(accepted({ ORCH_MODEL_GATEWAY_ANTHROPIC_URL: url }, 'agents.anthropicBaseUrl')).toBe(
      true,
    );
    expect(accepted({ ORCH_MODEL_GATEWAY_OPENAI_URL: url }, 'agents.openaiBaseUrl')).toBe(true);
  });

  it('are accepted at the edges of each numeric variable', () => {
    const env = {
      ORCH_SESSION_TTL_HOURS: '1',
      ORCH_SANDBOX_CPUS: '0.001',
      ORCH_SANDBOX_MEMORY_MB: '64',
      ORCH_SANDBOX_PIDS_LIMIT: '16',
      ORCH_MAX_SANDBOXES: '1',
      ORCH_SANDBOX_IDLE_STOP_MINUTES: '525600',
      ORCH_SESSION_HISTORY_MAX_BYTES: '1024',
      ORCH_BLOB_MAX_SESSION_BYTES: '1',
      ORCH_BLOB_MAX_STORE_BYTES: '1',
      ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES: '1',
      ORCH_AUDIT_RETENTION_DAYS: '36500',
      ORCH_MODEL_USAGE_RETENTION_DAYS: '1',
    };
    for (const key of INSTALLATION_SETTING_KEYS) expect(accepted(env, key), key).toBe(true);
  });
});

describe('allowed hosts from ORCH_EGRESS_ALLOWLIST', () => {
  const allowedHosts = (text: string) =>
    settings({ ORCH_EGRESS_ALLOWLIST: text })['network.allowedHosts'];
  const rule = (host: string, wildcard = false, port: number | null = null) => ({
    host,
    wildcard,
    port,
  });
  const sorted = (rules: readonly unknown[]) => rules.map((entry) => JSON.stringify(entry)).sort();

  it('keeps the built-in list apart from the added rules', () => {
    expect(allowedHosts('pkgs.example.com default *.corp.example.com')).toEqual({
      builtIn: true,
      rules: [rule('pkgs.example.com'), rule('corp.example.com', true)],
    });
  });

  it('lists every rule when the built-in list is not included', () => {
    expect(allowedHosts('pkgs.example.com, registry.npmjs.org')).toEqual({
      builtIn: false,
      rules: [rule('pkgs.example.com'), rule('registry.npmjs.org')],
    });
  });

  it.each([
    'default',
    'default,pkgs.example.com:8443,[2001:db8::1]:443,2001:db8::2,10.0.0.5',
    'registry.npmjs.org,*.githubusercontent.com',
  ])('allows exactly the hosts the configuration allows for %s', (text) => {
    const config = loadConfig({ ...BASE, ORCH_EGRESS_ALLOWLIST: text });
    const { builtIn, rules } = environmentSettings(config)['network.allowedHosts'];
    expect(sorted([...(builtIn ? parseEgressAllowlist(undefined) : []), ...rules])).toEqual(
      sorted(config.egress.allowlist),
    );
  });
});

describe('areas', () => {
  it('cover every setting exactly once', () => {
    const config = loadConfig(BASE);
    const keys = Object.values(INSTALLATION_SETTINGS_AREAS).flatMap((area) =>
      Object.keys(area.fromConfig(config)).map((key) => {
        expect(INSTALLATION_SETTINGS[key as InstallationSettingKey].area).toBe(area.area);
        return key;
      }),
    );
    expect(keys.sort()).toEqual([...INSTALLATION_SETTING_KEYS].sort());
  });
});
