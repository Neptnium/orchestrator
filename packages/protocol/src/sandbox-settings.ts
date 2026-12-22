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

/**
 * What the workspace policy adds on top of the server's sandbox settings,
 * for the controls of Settings › Sandboxes that show the value in effect:
 * null (or false) where the policy sets nothing.
 */
export const SandboxPolicyRefinementsSchema = z.object({
  /** The policy requires hardened sandboxes, whatever the server's isolation. */
  requireHardenedSandbox: z.boolean(),
  /** The registries the policy narrows project images to. */
  allowedImageRegistries: z.array(z.string()).nullable(),
  /** False when the policy forbids Dockerfile builds. */
  allowDockerfileBuilds: z.boolean().nullable(),
  /** The policy's cap on the processes of one sandbox. */
  pidsLimit: z.int().positive().nullable(),
  /** The policy's cap on the disk of one sandbox, in bytes. */
  diskBytes: z.int().positive().nullable(),
});

/** The workspace policy's refinements, see {@link SandboxPolicyRefinementsSchema}. */
export type SandboxPolicyRefinements = z.infer<typeof SandboxPolicyRefinementsSchema>;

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
  /** What the workspace policy adds on top (the policy's old Policies page fields). */
  policy: SandboxPolicyRefinementsSchema,
  /**
   * Whether the provider enforces a disk cap per sandbox (Kubernetes with
   * volume quotas), and the volume size that bounds it, in bytes.
   */
  disk: z.object({ capped: z.boolean(), volumeBytes: z.int().positive().nullable() }),
});

/** The sandbox settings as the page reads them, see {@link SandboxSettingsViewSchema}. */
export type SandboxSettingsView = z.infer<typeof SandboxSettingsViewSchema>;

/**
 * The settings whose control on Settings › Sandboxes can also replace the
 * workspace policy's refinement of them: isolation (the policy can require
 * hardened sandboxes), project images (narrow the registries, forbid
 * Dockerfile builds) and the process cap (a lower cap).
 */
export const SANDBOX_FOLDABLE_KEYS = [
  'sandboxes.isolation',
  'sandboxes.imageRegistries',
  'sandboxes.dockerfileBuilds',
  'sandboxes.pidsLimit',
] as const satisfies readonly SandboxSettingKey[];

/** One of {@link SANDBOX_FOLDABLE_KEYS}. */
export type SandboxFoldableKey = (typeof SANDBOX_FOLDABLE_KEYS)[number];

/**
 * Body of `PUT` {@link SANDBOX_SETTINGS_ROUTE}: the settings to change. A
 * missing key keeps its value. The server also refuses a largest sandbox
 * below the starting size.
 *
 * @remarks
 * A save changes the server's values and leaves the workspace policy alone,
 * unless it says otherwise: `fold` lists the settings saved whose policy
 * refinement it also removes, so that the value saved is the value in
 * effect (the page sends it for the control it saves). `diskBytes` is the
 * disk cap of one sandbox, kept in the policy (null removes it); a provider
 * that cannot enforce it refuses a value.
 */
export const SandboxSettingsUpdateSchema = SandboxSettingValuesSchema.partial()
  .extend({
    fold: z.array(z.enum(SANDBOX_FOLDABLE_KEYS)).max(SANDBOX_FOLDABLE_KEYS.length).optional(),
    /**
     * The policy refinements the page showed, for the settings it folds: the
     * server compares them under the policy lock and refuses the save (409
     * `sandbox_policy_changed`) when the policy changed since.
     */
    expected: z.lazy(() => SandboxPolicyRefinementsSchema.partial()).optional(),
    diskBytes: z.int().positive().nullable().optional(),
    /**
     * Removes the policy's process cap without setting the server's (a
     * provider that cannot enforce one refuses sessions while it is set).
     */
    removePolicyPidsLimit: z.literal(true).optional(),
  })
  .refine((update) => (update.fold ?? []).length === 0 || update.expected !== undefined, {
    error: 'A save that folds a policy restriction says which one it saw (expected)',
    path: ['expected'],
  });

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

/** Where the value in effect of a control comes from. */
export type SandboxControlSource = 'server' | 'policy';

/** The value in effect of each single-home control of Settings › Sandboxes. */
export interface EffectiveSandboxControls {
  /** Isolation of new sandboxes, and whether the policy is what makes it hardened. */
  isolation: { value: SandboxSettingValues['sandboxes.isolation']; source: SandboxControlSource };
  /** Registries project images may come from: the server's, narrowed by the policy's. */
  imageRegistries: { value: string[]; source: SandboxControlSource };
  /** Whether projects may build their image from a Dockerfile. */
  dockerfileBuilds: { value: boolean; source: SandboxControlSource };
  /** Processes one sandbox may run: the lower of the server's and the policy's. */
  pidsLimit: { value: number; source: SandboxControlSource };
}

/**
 * Gives what a sandbox gets from each single-home control: the rule the
 * server enforces (`sandboxProfileFor`, `sandboxImageRefusal` with
 * `imagePolicyViolations`, `sandboxResourcesFor`), so the page shows the
 * value in effect and where it comes from.
 * @param values - The server's sandbox settings.
 * @param policy - What the workspace policy adds on top.
 * @returns The values in effect.
 */
export function effectiveSandboxControls(
  values: Pick<
    SandboxSettingValues,
    | 'sandboxes.isolation'
    | 'sandboxes.imageRegistries'
    | 'sandboxes.dockerfileBuilds'
    | 'sandboxes.pidsLimit'
  >,
  policy: SandboxPolicyRefinements,
): EffectiveSandboxControls {
  const server = values['sandboxes.imageRegistries'];
  const narrowed = policy.allowedImageRegistries;
  const pids = values['sandboxes.pidsLimit'];
  return {
    isolation:
      values['sandboxes.isolation'] === 'hardened' || !policy.requireHardenedSandbox
        ? { value: values['sandboxes.isolation'], source: 'server' }
        : { value: 'hardened', source: 'policy' },
    imageRegistries:
      narrowed === null || server.every((registry) => narrowed.includes(registry))
        ? { value: server, source: 'server' }
        : { value: server.filter((registry) => narrowed.includes(registry)), source: 'policy' },
    dockerfileBuilds:
      values['sandboxes.dockerfileBuilds'] && policy.allowDockerfileBuilds === false
        ? { value: false, source: 'policy' }
        : { value: values['sandboxes.dockerfileBuilds'], source: 'server' },
    pidsLimit:
      policy.pidsLimit !== null && policy.pidsLimit < pids
        ? { value: policy.pidsLimit, source: 'policy' }
        : { value: pids, source: 'server' },
  };
}

/** The policy refinement each foldable setting replaces. */
export const SANDBOX_FOLD_REFINEMENTS = {
  'sandboxes.isolation': 'requireHardenedSandbox',
  'sandboxes.imageRegistries': 'allowedImageRegistries',
  'sandboxes.dockerfileBuilds': 'allowDockerfileBuilds',
  'sandboxes.pidsLimit': 'pidsLimit',
} as const satisfies Record<SandboxFoldableKey, keyof SandboxPolicyRefinements>;
