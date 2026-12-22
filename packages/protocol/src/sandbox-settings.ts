import { z } from 'zod';
import {
  INSTALLATION_SETTINGS,
  type InstallationSettingKeyOf,
  InstallationSettingSourceSchema,
} from './installation-settings.js';
import { SandboxComputeTierSchema } from './organization-policies.js';
import { SandboxComputeLimitsSchema } from './resource-requests.js';

/** Settings page of sandbox compute: size, running at once, idle stop, isolation, images. */
export const SANDBOX_SETTINGS_PAGE_PATH = '/settings/organization/sandboxes';

/** API route that reads (`GET`) and saves (`PUT`) the sandbox settings. */
export const SANDBOX_SETTINGS_ROUTE = '/api/settings/sandboxes';

/** The installation settings shown on the sandbox settings page, in display order. */
export const SANDBOX_SETTING_KEYS = [
  'sandboxes.defaultCpus',
  'sandboxes.defaultMemoryBytes',
  'sandboxes.resourceMax',
  'sandboxes.pidsLimit',
  'sandboxes.maxRunning',
  'sandboxes.runningTotal',
  'sandboxes.runningPerPerson',
  'sandboxes.runningPerProject',
  'sandboxes.sessionsTotal',
  'sandboxes.sessionsPerPerson',
  'sandboxes.idleStopMinutes',
  'sandboxes.isolation',
  'sandboxes.imageRegistries',
  'sandboxes.dockerfileBuilds',
] as const satisfies readonly InstallationSettingKeyOf<'sandboxes'>[];

/** One of {@link SANDBOX_SETTING_KEYS}. */
export type SandboxSettingKey = (typeof SANDBOX_SETTING_KEYS)[number];

/** Schema of the key of a sandbox setting. */
export const SandboxSettingKeySchema = z.enum(SANDBOX_SETTING_KEYS);

/**
 * The value of each sandbox setting, with the schema the settings store
 * checks it with. `sandboxes.resourceMax` is null when the largest sandbox
 * is the starting size.
 */
export const SandboxSettingValuesSchema = z.strictObject({
  'sandboxes.defaultCpus': INSTALLATION_SETTINGS['sandboxes.defaultCpus'].schema,
  'sandboxes.defaultMemoryBytes': INSTALLATION_SETTINGS['sandboxes.defaultMemoryBytes'].schema,
  'sandboxes.resourceMax': INSTALLATION_SETTINGS['sandboxes.resourceMax'].schema,
  'sandboxes.pidsLimit': INSTALLATION_SETTINGS['sandboxes.pidsLimit'].schema,
  'sandboxes.maxRunning': INSTALLATION_SETTINGS['sandboxes.maxRunning'].schema,
  'sandboxes.runningTotal': INSTALLATION_SETTINGS['sandboxes.runningTotal'].schema,
  'sandboxes.runningPerPerson': INSTALLATION_SETTINGS['sandboxes.runningPerPerson'].schema,
  'sandboxes.runningPerProject': INSTALLATION_SETTINGS['sandboxes.runningPerProject'].schema,
  'sandboxes.sessionsTotal': INSTALLATION_SETTINGS['sandboxes.sessionsTotal'].schema,
  'sandboxes.sessionsPerPerson': INSTALLATION_SETTINGS['sandboxes.sessionsPerPerson'].schema,
  'sandboxes.idleStopMinutes': INSTALLATION_SETTINGS['sandboxes.idleStopMinutes'].schema,
  'sandboxes.isolation': INSTALLATION_SETTINGS['sandboxes.isolation'].schema,
  'sandboxes.imageRegistries': INSTALLATION_SETTINGS['sandboxes.imageRegistries'].schema,
  'sandboxes.dockerfileBuilds': INSTALLATION_SETTINGS['sandboxes.dockerfileBuilds'].schema,
});

/** The values of the sandbox settings, see {@link SandboxSettingValuesSchema}. */
export type SandboxSettingValues = z.infer<typeof SandboxSettingValuesSchema>;

/**
 * Where a sandbox setting's value comes from: `default` when nothing is
 * stored, otherwise the stored row's source (`imported` from the
 * environment variable at the upgrade, `user` saved on the page,
 * `environment` while a failed import left the environment's copy).
 */
export const SandboxSettingOriginSchema = z.union([
  z.literal('default'),
  InstallationSettingSourceSchema,
]);

/** One of the origins of {@link SandboxSettingOriginSchema}. */
export type SandboxSettingOrigin = z.infer<typeof SandboxSettingOriginSchema>;

/** Response of `GET` and `PUT` {@link SANDBOX_SETTINGS_ROUTE}. */
export const SandboxSettingsViewSchema = z.object({
  /** Each setting's value. */
  values: SandboxSettingValuesSchema,
  /** Where each value comes from. */
  origins: z.record(SandboxSettingKeySchema, SandboxSettingOriginSchema),
  /**
   * The environment variable each setting was imported from, named where an
   * imported value is shown. Null for a setting that never had one: an
   * imported value of it was moved from the budgets and the policy by the
   * migration `running-at-once`.
   */
  variables: z.record(SandboxSettingKeySchema, z.string().nullable()),
  /** The largest sandbox the server allows: `sandboxes.resourceMax`, or the starting size. */
  ceiling: SandboxComputeLimitsSchema,
  /** The sandbox provider: Kubernetes cannot enforce a process limit. */
  provider: z.string().min(1).max(100),
  /** Whether the caller may save (an instance administrator). */
  canManage: z.boolean(),
});

/** The sandbox settings as the page reads them, see {@link SandboxSettingsViewSchema}. */
export type SandboxSettingsView = z.infer<typeof SandboxSettingsViewSchema>;

/**
 * Body of `PUT` {@link SANDBOX_SETTINGS_ROUTE}: the settings to change. A
 * missing key keeps its value. The server also refuses a largest sandbox
 * below the starting size.
 */
export const SandboxSettingsUpdateSchema = SandboxSettingValuesSchema.partial();

/** A change of sandbox settings, see {@link SandboxSettingsUpdateSchema}. */
export type SandboxSettingsUpdate = z.infer<typeof SandboxSettingsUpdateSchema>;

/**
 * Path of `PUT`: the size tiers of an organization's policy, saved from the
 * sandbox settings page. Only the three tiers change; the rest of the policy
 * (disk and process caps included) is kept as the server has it.
 * @param organizationId - The organization.
 * @returns The API path.
 */
export function sandboxSizePolicyPath(organizationId: string): string {
  return `/api/organizations/${organizationId}/policies/sandbox-size`;
}

/**
 * Body of `PUT` {@link sandboxSizePolicyPath}: the three size tiers. A tier
 * or a resource left out inherits (its value is cleared from the policy).
 */
export const SandboxSizeUpdateSchema = z.strictObject({
  default: SandboxComputeTierSchema.optional(),
  autoApproveMax: SandboxComputeTierSchema.optional(),
  approvalMax: SandboxComputeTierSchema.optional(),
});

/** The size tiers being saved, see {@link SandboxSizeUpdateSchema}. */
export type SandboxSizeUpdate = z.infer<typeof SandboxSizeUpdateSchema>;
