import {
  GIB,
  INSTALLATION_SETTINGS,
  SANDBOX_SETTING_KEYS,
  type SandboxSettingKey,
  type SandboxSettingOrigin,
  type SandboxSettingsView,
  SandboxSettingsViewSchema,
} from '@app/protocol';
import { resourceCeiling } from '../sandbox-resources/data.ts';

const variables = Object.fromEntries(
  SANDBOX_SETTING_KEYS.map((key) => [key, INSTALLATION_SETTINGS[key].legacyVariable]),
) as Record<SandboxSettingKey, string>;

const origins = (
  set: Partial<Record<SandboxSettingKey, SandboxSettingOrigin>>,
): Record<SandboxSettingKey, SandboxSettingOrigin> =>
  Object.fromEntries(SANDBOX_SETTING_KEYS.map((key) => [key, set[key] ?? 'default'])) as Record<
    SandboxSettingKey,
    SandboxSettingOrigin
  >;

/**
 * An upgraded installation, as its instance administrator sees it: the
 * ceiling and the registries came from its environment, the idle stop was
 * saved on the page. The ceiling is the one the policy fixtures use.
 */
export const sandboxSettings: SandboxSettingsView = SandboxSettingsViewSchema.parse({
  values: {
    'sandboxes.defaultCpus': 2,
    'sandboxes.defaultMemoryBytes': 2 * GIB,
    'sandboxes.resourceMax': resourceCeiling,
    'sandboxes.pidsLimit': 512,
    'sandboxes.maxRunning': 12,
    // Moved from a member's budget at the upgrade (migration running-at-once).
    'sandboxes.runningTotal': null,
    'sandboxes.runningPerPerson': 2,
    'sandboxes.runningPerProject': null,
    'sandboxes.sessionsTotal': null,
    'sandboxes.sessionsPerPerson': null,
    'sandboxes.idleStopMinutes': 30,
    'sandboxes.isolation': 'standard',
    'sandboxes.imageRegistries': ['ghcr.io', 'registry.example.com'],
    'sandboxes.dockerfileBuilds': false,
  },
  origins: origins({
    'sandboxes.resourceMax': 'imported',
    'sandboxes.maxRunning': 'imported',
    'sandboxes.runningPerPerson': 'imported',
    'sandboxes.imageRegistries': 'imported',
    'sandboxes.idleStopMinutes': 'user',
  }),
  variables,
  ceiling: resourceCeiling,
  provider: 'docker',
  canManage: true,
  policy: {
    requireHardenedSandbox: false,
    allowedImageRegistries: null,
    allowDockerfileBuilds: null,
    pidsLimit: null,
    diskBytes: null,
  },
  disk: { capped: false, volumeBytes: null },
});

/** The same settings for an organization administrator: read only. */
export const sandboxSettingsReadOnly: SandboxSettingsView = SandboxSettingsViewSchema.parse({
  ...sandboxSettings,
  canManage: false,
});

/**
 * A fresh installation: every value at its default, so the largest sandbox
 * is the starting size.
 */
export const sandboxSettingsDefaults: SandboxSettingsView = SandboxSettingsViewSchema.parse({
  ...sandboxSettings,
  values: {
    ...sandboxSettings.values,
    'sandboxes.resourceMax': null,
    'sandboxes.maxRunning': 5,
    'sandboxes.runningPerPerson': null,
    'sandboxes.idleStopMinutes': 0,
    'sandboxes.imageRegistries': [],
  },
  origins: origins({}),
  ceiling: { cpus: 2, memoryBytes: 2 * GIB },
});

/**
 * The workspace policy refines every single-home control: it requires
 * hardened sandboxes, narrows the registries, forbids Dockerfile builds and
 * caps processes and disk, on Kubernetes with volume quotas. The page shows
 * the values in effect, each marked as set by the policy.
 */
export const sandboxSettingsWithPolicy: SandboxSettingsView = SandboxSettingsViewSchema.parse({
  ...sandboxSettings,
  values: { ...sandboxSettings.values, 'sandboxes.dockerfileBuilds': true },
  provider: 'kubernetes',
  policy: {
    requireHardenedSandbox: true,
    allowedImageRegistries: ['ghcr.io'],
    allowDockerfileBuilds: false,
    pidsLimit: 256,
    diskBytes: 20 * GIB,
  },
  disk: { capped: true, volumeBytes: 50 * GIB },
});
