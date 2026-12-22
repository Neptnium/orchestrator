import { describe, expect, it } from 'vitest';
import {
  INSTALLATION_SETTING_AREAS,
  INSTALLATION_SETTING_KEYS,
  INSTALLATION_SETTINGS,
  InstallationSettingSourceSchema,
  defaultInstallationSettings,
  installationSettingDefinition,
  isInstallationSettingKey,
} from './installation-settings.js';

describe('installation settings', () => {
  it('names each setting after its area', () => {
    for (const key of INSTALLATION_SETTING_KEYS) {
      const { area } = installationSettingDefinition(key);
      expect(key.startsWith(`${area}.`), key).toBe(true);
      expect(INSTALLATION_SETTING_AREAS).toContain(area);
    }
  });

  it('declares every area the pages need, with the settings of each', () => {
    const count = (area: string) =>
      INSTALLATION_SETTING_KEYS.filter((key) => installationSettingDefinition(key).area === area)
        .length;
    expect(
      Object.fromEntries(INSTALLATION_SETTING_AREAS.map((area) => [area, count(area)])),
    ).toEqual({ signIn: 1, sandboxes: 14, network: 1, data: 7, agents: 3 });
  });

  it('replaces one distinct environment variable per setting that had one', () => {
    const variables = INSTALLATION_SETTING_KEYS.map(
      (key) => installationSettingDefinition(key).legacyVariable,
    ).filter((variable) => variable !== null);
    expect(new Set(variables).size).toBe(variables.length);
    for (const variable of variables) expect(variable).toMatch(/^ORCH_[A-Z0-9_]+$/);
    // The limits running at once moved from the budgets and the policy.
    expect(
      INSTALLATION_SETTING_KEYS.filter(
        (key) => installationSettingDefinition(key).legacyVariable === null,
      ),
    ).toEqual([
      'sandboxes.runningTotal',
      'sandboxes.runningPerPerson',
      'sandboxes.runningPerProject',
      'sandboxes.sessionsTotal',
      'sandboxes.sessionsPerPerson',
    ]);
  });

  it('has a default that its own schema accepts, a page and a summary', () => {
    for (const key of INSTALLATION_SETTING_KEYS) {
      const definition = installationSettingDefinition(key);
      expect(definition.schema.safeParse(definition.defaultValue).success, key).toBe(true);
      expect(definition.page, key).toMatch(/ › /);
      expect(definition.summary.length, key).toBeGreaterThan(10);
    }
  });

  it('keeps the defaults the environment variables had', () => {
    expect(defaultInstallationSettings()).toMatchObject({
      'signIn.sessionHours': 720,
      'sandboxes.defaultCpus': 2,
      'sandboxes.defaultMemoryBytes': 2048 * 1024 ** 2,
      'sandboxes.resourceMax': null,
      'sandboxes.pidsLimit': 512,
      'sandboxes.maxRunning': 5,
      'sandboxes.idleStopMinutes': 0,
      'sandboxes.isolation': 'standard',
      'sandboxes.imageRegistries': [],
      'sandboxes.dockerfileBuilds': false,
      'network.allowedHosts': { builtIn: true, rules: [] },
      'data.sessionHistoryBytes': 64 * 1024 ** 2,
      'data.sessionFileBytes': 512 * 1024 ** 2,
      'data.fileStoreBytes': 8 * 1024 ** 3,
      'data.attachmentBytesPerUser': 2 * 1024 ** 3,
      'data.attachmentRetentionHours': 0,
      'data.auditRetentionDays': 0,
      'data.usageRetentionDays': 400,
      'agents.gatewayOnly': false,
      'agents.anthropicBaseUrl': 'https://api.anthropic.com',
      'agents.openaiBaseUrl': 'https://api.openai.com',
    });
    expect(Object.keys(defaultInstallationSettings())).toEqual(INSTALLATION_SETTING_KEYS);
  });

  it('returns defaults a caller can change without changing the registry', () => {
    const settings = defaultInstallationSettings();
    settings['sandboxes.imageRegistries'].push('registry.example.com');
    settings['network.allowedHosts'].rules.push({
      host: 'pkgs.example.com',
      wildcard: false,
      port: null,
    });
    expect(defaultInstallationSettings()['sandboxes.imageRegistries']).toEqual([]);
    expect(INSTALLATION_SETTINGS['network.allowedHosts'].defaultValue.rules).toEqual([]);
  });

  it('accepts what the environment variables accepted', () => {
    const accepts = (key: string, value: unknown) =>
      isInstallationSettingKey(key) &&
      installationSettingDefinition(key).schema.safeParse(value).success;
    expect(accepts('sandboxes.defaultCpus', 0.001)).toBe(true);
    expect(accepts('sandboxes.defaultCpus', 0)).toBe(false);
    expect(accepts('sandboxes.defaultMemoryBytes', 64 * 1024 ** 2)).toBe(true);
    expect(accepts('sandboxes.defaultMemoryBytes', 64 * 1024 ** 2 - 1)).toBe(false);
    expect(accepts('sandboxes.resourceMax', { cpus: 8, memoryBytes: 16 * 1024 ** 3 })).toBe(true);
    expect(accepts('sandboxes.resourceMax', { cpus: 8 })).toBe(false);
    expect(accepts('sandboxes.isolation', 'hardened')).toBe(true);
    expect(accepts('sandboxes.imageRegistries', ['registry.example.com', 'docker.io'])).toBe(true);
    const hosts = (rule: unknown) =>
      accepts('network.allowedHosts', { builtIn: false, rules: [rule] });
    expect(hosts({ host: 'example.com', wildcard: true, port: 8443 })).toBe(true);
    expect(hosts({ host: '2001:db8::1', wildcard: false, port: null })).toBe(true);
    expect(
      hosts({
        host: `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(47)}.xn--bcher-kva`,
        wildcard: true,
        port: 65_535,
      }),
    ).toBe(true);
    expect(hosts({ host: 'Example.COM', wildcard: false, port: null })).toBe(false);
    expect(hosts({ host: 'not a host', wildcard: false, port: null })).toBe(false);
    expect(hosts({ host: '10.0.0.5', wildcard: true, port: null })).toBe(false);
    expect(hosts({ host: 'com', wildcard: true, port: null })).toBe(false);
    expect(hosts({ host: 'example.com', wildcard: false, port: 0 })).toBe(false);
    expect(hosts('example.com')).toBe(false);
    expect(accepts('data.auditRetentionDays', 36_501)).toBe(false);
    expect(accepts('agents.anthropicBaseUrl', 'https://gateway.example.com/anthropic')).toBe(true);
    expect(accepts('agents.anthropicBaseUrl', 'https://user:secret@example.com')).toBe(false);
    expect(accepts('agents.anthropicBaseUrl', 'https://example.com/')).toBe(false);
    expect(accepts('agents.anthropicBaseUrl', 'ftp://example.com')).toBe(false);
  });

  it('recognises its keys and its sources', () => {
    expect(isInstallationSettingKey('sandboxes.defaultCpus')).toBe(true);
    expect(isInstallationSettingKey('sandboxes.unknown')).toBe(false);
    expect(isInstallationSettingKey('toString')).toBe(false);
    expect(InstallationSettingSourceSchema.options).toEqual(['environment', 'imported', 'user']);
  });
});
