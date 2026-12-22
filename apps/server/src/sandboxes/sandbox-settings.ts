import { sql } from 'kysely';
import {
  formatSandboxMemory,
  INSTALLATION_SETTINGS,
  type InstallationSettings,
  type Me,
  type OrganizationPolicy,
  SANDBOX_FOLD_REFINEMENTS,
  type SandboxFoldableKey,
  type SandboxPolicyRefinements,
  StoredOrganizationPolicySchema,
  SANDBOX_RESOURCE_TIERS,
  SANDBOX_SETTING_KEYS,
  type SandboxComputeTier,
  SandboxResourceLimitsSchema,
  type SandboxSizeUpdate,
  type SandboxComputeLimits,
  type SandboxProfile,
  type SandboxSettingKey,
  type SandboxSettingOrigin,
  type SandboxSettingsUpdate,
  type SandboxSettingsView,
  type SandboxSettingValues,
} from '@app/protocol';
import { apiError } from '../common/api-error.js';
import type { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import type { Db, DbOrTx, Tx } from '../db/database.js';
import { supportsCap } from '../organizations/policy-checks.js';
import type { SandboxProvider } from '../sandbox/sandbox-provider.js';
import {
  lockInstallationSettings,
  readImportedAreas,
  readInstallationSettings,
  sameSettingValue,
  writeInstallationSetting,
} from '../settings/installation-settings-store.js';
import { environmentSettings } from '../settings/areas/index.js';
import {
  IMPORT_LOCK_TIMEOUT_MS,
  IMPORT_STATEMENT_TIMEOUT_MS,
} from '../settings/environment-import.js';

/**
 * The installation's sandbox settings as the server uses them, read from the
 * settings store (Settings › Sandboxes).
 *
 * @remarks
 * The field names are those the configuration used (`config.sandbox`), so a
 * reader moved to the store changes where it reads, not what. The store's
 * `sandboxes.resourceMax` is `null` when the largest sandbox is the starting
 * size; here it is resolved to a value.
 */
export interface SandboxSettings {
  /** CPU cores a new sandbox starts with when the policy sets no default. */
  readonly cpus: number;
  /** Memory in bytes a new sandbox starts with when the policy sets no default. */
  readonly memoryBytes: number;
  /** Largest sandbox the server allows, never below the starting size. */
  readonly resourceMax: SandboxComputeLimits;
  /** Whether {@link SandboxSettings.resourceMax} was set, rather than the starting size. */
  readonly resourceMaxSet: boolean;
  /** Processes one sandbox may run. */
  readonly pidsLimit: number;
  /** Sandboxes that may run at once on the installation. */
  readonly maxActive: number;
  /** Minutes of inactivity before a sandbox is suspended; 0 never suspends. */
  readonly idleStopMinutes: number;
  /** Isolation of new sandboxes, before any policy that requires hardened ones. */
  readonly profile: SandboxProfile;
  /** Registries projects may pull their sandbox image from. */
  readonly allowedRegistries: ReadonlySet<string>;
  /** Whether projects may build their sandbox image from a Dockerfile. */
  readonly dockerfileBuilds: boolean;
}

/**
 * Builds the sandbox settings from the installation settings.
 *
 * @remarks
 * A ceiling below the starting size cannot be saved, but a row written by
 * hand could hold one: each resource of the ceiling is then raised to the
 * starting value, as the configuration refused a lower one.
 * @param values - Every installation setting, as the store gives them.
 * @returns The sandbox settings.
 */
export function sandboxSettingsFrom(values: InstallationSettings): SandboxSettings {
  const cpus = values['sandboxes.defaultCpus'];
  const memoryBytes = values['sandboxes.defaultMemoryBytes'];
  const max = values['sandboxes.resourceMax'];
  return {
    cpus,
    memoryBytes,
    resourceMax: {
      cpus: Math.max(cpus, max?.cpus ?? cpus),
      memoryBytes: Math.max(memoryBytes, max?.memoryBytes ?? memoryBytes),
    },
    resourceMaxSet: max !== null,
    pidsLimit: values['sandboxes.pidsLimit'],
    maxActive: values['sandboxes.maxRunning'],
    idleStopMinutes: values['sandboxes.idleStopMinutes'],
    profile: values['sandboxes.isolation'],
    allowedRegistries: new Set(values['sandboxes.imageRegistries']),
    dockerfileBuilds: values['sandboxes.dockerfileBuilds'],
  };
}

/** The sandbox settings in effect, with where each comes from. */
interface EffectiveSandboxSettings {
  /** Every installation setting; the sandbox ones as they apply. */
  values: InstallationSettings;
  /** Where each sandbox setting's value comes from. */
  origins: Record<SandboxSettingKey, SandboxSettingOrigin>;
}

/**
 * Reads the sandbox settings in effect.
 *
 * @remarks
 * The store decides a setting once the area is marked as imported, or once
 * the setting was saved in the app or imported for good: the import's own
 * rule (`environment-import.ts`). Before that (the import has not run on
 * this database, or failed), the environment variable keeps deciding,
 * never the registry default: an upgrade whose first import timed out keeps
 * its limits.
 * @param db - Database or transaction for the read.
 * @param config - The configuration, for the environment's values.
 * @returns The values and their origins.
 */
async function readEffective(db: DbOrTx, config: AppConfig): Promise<EffectiveSandboxSettings> {
  // The mark first, then the rows. The import writes its rows and the mark
  // in one transaction: a mark seen here means the rows read next hold the
  // imported values; without it, a row is either the environment's copy (the
  // environment decides) or, if the import committed in between, `imported`
  // (the row decides). Rows first could see "no row" and then the mark, and
  // apply the registry default. This holds in the caller's read-committed
  // transaction too.
  const imported = (await readImportedAreas(db)).has('sandboxes');
  const snapshot = await readInstallationSettings(db);
  const environment = environmentSettings(config);
  const values = { ...snapshot.values };
  const origins = {} as Record<SandboxSettingKey, SandboxSettingOrigin>;
  for (const key of SANDBOX_SETTING_KEYS) {
    // A refused row reads as its default, and is shown as one.
    const row = snapshot.invalid.includes(key) ? undefined : snapshot.stored.get(key);
    if (imported || (row !== undefined && row.source !== 'environment')) {
      origins[key] = row?.source ?? 'default';
      continue;
    }
    (values as Record<SandboxSettingKey, unknown>)[key] = environment[key];
    origins[key] = sameSettingValue(environment[key], INSTALLATION_SETTINGS[key].defaultValue)
      ? 'default'
      : 'environment';
  }
  return { values, origins };
}

/**
 * Reads the installation's sandbox settings: from the store, or from the
 * environment while the store does not decide them yet (see
 * the remarks of `readEffective`).
 *
 * @remarks
 * Nothing is cached: Postgres is the source of truth, and a value saved on
 * Settings › Sandboxes applies to the next read on every server. Pass the
 * transaction when the settings must agree with other rows read in it.
 * @param db - Database or transaction for the read.
 * @param config - The configuration, for the environment's values before the import.
 * @returns The sandbox settings.
 */
export async function readSandboxSettings(db: DbOrTx, config: AppConfig): Promise<SandboxSettings> {
  return sandboxSettingsFrom((await readEffective(db, config)).values);
}

/**
 * Reads the sandbox settings while the server starts, never failing nor
 * holding the start.
 *
 * @remarks
 * A start must not stop on the settings store (`docs/settings-store.md`):
 * the read waits at most as long as the import does for a lock, and runs no
 * longer than its statements, so a session holding the tables cannot hold
 * the start. When the read fails, the environment's values apply, as they
 * do when the import fails, and a warning says so. Only start-time
 * decisions use this (the isolation check, the job workers' concurrency);
 * every other reader reads the store when it needs a value.
 * @param db - Database.
 * @param config - The configuration, whose environment values are the fallback.
 * @param logger - Receives the warning.
 * @param options - Lock and statement timeouts, in milliseconds (the import's by default).
 * @returns The sandbox settings.
 */
export async function readSandboxSettingsAtStart(
  db: Db,
  config: AppConfig,
  logger: JsonLogger,
  options: { lockTimeoutMs?: number; statementTimeoutMs?: number } = {},
): Promise<SandboxSettings> {
  const lockTimeout = String(options.lockTimeoutMs ?? IMPORT_LOCK_TIMEOUT_MS);
  const statementTimeout = String(options.statementTimeoutMs ?? IMPORT_STATEMENT_TIMEOUT_MS);
  try {
    return await db.transaction().execute(async (tx) => {
      await sql`
        select set_config('lock_timeout', ${lockTimeout}, true),
          set_config('statement_timeout', ${statementTimeout}, true)
      `.execute(tx);
      return readSandboxSettings(tx, config);
    });
  } catch (error) {
    logger.warn('sandbox settings could not be read: the environment values apply', {
      error: error instanceof Error ? error.message : String(error),
    });
    return sandboxSettingsFrom(environmentSettings(config));
  }
}

function pick(values: InstallationSettings): SandboxSettingValues {
  return Object.fromEntries(
    SANDBOX_SETTING_KEYS.map((key) => [key, values[key]]),
  ) as SandboxSettingValues;
}

function view(
  effective: EffectiveSandboxSettings,
  policy: SandboxPolicyRefinements,
  config: AppConfig,
  provider: string,
  canManage: boolean,
): SandboxSettingsView {
  const variables = Object.fromEntries(
    SANDBOX_SETTING_KEYS.map((key) => [key, INSTALLATION_SETTINGS[key].legacyVariable]),
  ) as Record<SandboxSettingKey, string>;
  const capped = supportsCap(config, 'diskBytes');
  return {
    values: pick(effective.values),
    origins: effective.origins,
    variables,
    ceiling: sandboxSettingsFrom(effective.values).resourceMax,
    provider,
    canManage,
    policy,
    disk: {
      capped,
      volumeBytes: capped ? config.sandbox.kubernetes.volumeMiB * 1024 ** 2 : null,
    },
  };
}

/**
 * Reads what the workspace policy adds on top of the server's sandbox
 * settings: the fields of the former Policies page that Settings ›
 * Sandboxes now edits from one control each.
 * @param db - Database or transaction for the read.
 * @returns The refinements; none when no organization exists yet.
 */
export async function readPolicyRefinements(db: DbOrTx): Promise<SandboxPolicyRefinements> {
  // One organization per installation (organizations_singleton).
  const row = await db
    .selectFrom('organizations')
    .select('policy')
    .orderBy('is_default', 'desc')
    .executeTakeFirst();
  return refinementsOf(row === undefined ? {} : StoredOrganizationPolicySchema.parse(row.policy));
}

/**
 * Gives what a policy adds on top of the server's sandbox settings.
 * @param policy - The policy, as stored.
 * @returns Its refinements; null (or false) where it sets nothing.
 */
export function refinementsOf(policy: OrganizationPolicy): SandboxPolicyRefinements {
  return {
    requireHardenedSandbox: policy.requireHardenedSandbox === true,
    allowedImageRegistries: policy.allowedImageRegistries ?? null,
    allowDockerfileBuilds: policy.allowDockerfileBuilds ?? null,
    pidsLimit: policy.sandboxResources?.pidsLimit ?? null,
    diskBytes: policy.sandboxResources?.diskBytes ?? null,
  };
}

/**
 * Refuses a fold made against a policy that changed since the page read it:
 * the refinement of each folded setting must be the one the page showed
 * (`expected`), or the save would clear a restriction nobody saw.
 *
 * @remarks
 * Called on the policy read under its lock, inside the save's transaction.
 * @param current - The policy as stored now.
 * @param update - The save.
 * @throws HttpException 409 `sandbox_policy_changed`.
 */
export function requireExpectedRefinements(
  current: OrganizationPolicy,
  update: SandboxSettingsUpdate,
): void {
  const now = refinementsOf(current);
  const changed = (update.fold ?? []).some((key) => {
    const field = SANDBOX_FOLD_REFINEMENTS[key];
    return JSON.stringify(now[field]) !== JSON.stringify(update.expected?.[field] ?? null);
  });
  if (changed) {
    throw apiError(
      409,
      'The workspace policy changed since this page was read: reload it to see what applies now.',
      { code: 'sandbox_policy_changed' },
    );
  }
}

/**
 * Gives the policy a save of Settings › Sandboxes leaves: the refinement of
 * each setting the save lists in `fold` (and saves) is removed, so the value
 * saved is the value in effect, and the disk cap is set or removed. A save
 * without `fold` leaves every refinement as stored.
 * @param stored - The policy as stored.
 * @param update - The settings saved.
 * @returns The policy to store.
 */
export function withOneHome(
  stored: OrganizationPolicy,
  update: SandboxSettingsUpdate,
): OrganizationPolicy {
  const folded = (key: SandboxFoldableKey) =>
    (update.fold ?? []).includes(key) && update[key] !== undefined;
  const next: OrganizationPolicy = { ...stored };
  if (folded('sandboxes.isolation')) delete next.requireHardenedSandbox;
  if (folded('sandboxes.imageRegistries')) delete next.allowedImageRegistries;
  if (folded('sandboxes.dockerfileBuilds')) delete next.allowDockerfileBuilds;
  const resources = { ...next.sandboxResources };
  if (folded('sandboxes.pidsLimit') || update.removePolicyPidsLimit === true) {
    delete resources.pidsLimit;
  }
  if (update.diskBytes !== undefined) {
    if (update.diskBytes === null) delete resources.diskBytes;
    else resources.diskBytes = update.diskBytes;
  }
  if (Object.keys(resources).length === 0) delete next.sandboxResources;
  else next.sandboxResources = resources;
  return next;
}

/**
 * Refuses a disk cap the sandbox provider cannot enforce (Docker, or
 * Kubernetes without volume quotas): with one, every session would be
 * refused. Removing a cap (null) stays allowed.
 * @param update - The settings saved.
 * @param config - The configuration: the provider.
 * @throws HttpException 400 `sandbox_disk_cap_unsupported`.
 */
export function requireDiskCapSupported(update: SandboxSettingsUpdate, config: AppConfig): void {
  if (update.diskBytes === undefined || update.diskBytes === null) return;
  if (supportsCap(config, 'diskBytes')) return;
  throw apiError(
    400,
    'This sandbox provider cannot enforce a disk cap: leave it empty (Kubernetes with volume quotas can).',
    { code: 'sandbox_disk_cap_unsupported' },
  );
}

/**
 * Reads the sandbox settings as Settings › Sandboxes shows them.
 * @param db - Database.
 * @param config - The configuration, for the environment's values before the import.
 * @param provider - The sandbox provider's name.
 * @param canManage - Whether the caller may save them (an instance administrator).
 * @returns Each value with where it comes from, and the resolved ceiling.
 */
export async function sandboxSettingsView(
  db: DbOrTx,
  config: AppConfig,
  provider: string,
  canManage: boolean,
): Promise<SandboxSettingsView> {
  // The settings and the policy from one snapshot: the page never shows a
  // combination that was never in effect (a fold commits both at once).
  const read = async (tx: DbOrTx) =>
    view(
      await readEffective(tx, config),
      await readPolicyRefinements(tx),
      config,
      provider,
      canManage,
    );
  if (db.isTransaction) return read(db);
  return db.transaction().setIsolationLevel('repeatable read').execute(read);
}

/**
 * Lists why a set of sandbox settings cannot be saved: a largest sandbox
 * below the starting size, which no sandbox could start under.
 * @param values - The settings after the change.
 * @returns One message per refused resource.
 */
export function sandboxSettingsRefusals(values: SandboxSettingValues): string[] {
  const max = values['sandboxes.resourceMax'];
  if (max === null) return [];
  const refusals: string[] = [];
  if (max.cpus < values['sandboxes.defaultCpus']) {
    refusals.push(
      `The largest sandbox (${String(max.cpus)} vCPU) is below the starting size (${String(values['sandboxes.defaultCpus'])} vCPU).`,
    );
  }
  if (max.memoryBytes < values['sandboxes.defaultMemoryBytes']) {
    refusals.push(
      `The largest sandbox (${formatSandboxMemory(max.memoryBytes)}) is below the starting size (${formatSandboxMemory(values['sandboxes.defaultMemoryBytes'])}).`,
    );
  }
  return refusals;
}

/**
 * Lists why the sandbox provider could not run the isolation of a set of
 * sandbox settings: hardened Kubernetes pods need the kubelet's podPidsLimit
 * (`ORCH_KUBERNETES_POD_PIDS_LIMIT`) at most the processes of one sandbox,
 * the rule the configuration applied to `ORCH_SANDBOX_PROFILE` and the
 * provider applies to every hardened pod. Docker's prerequisites are the
 * engine's, checked by the provider itself.
 * @param values - The settings after the change.
 * @param config - The configuration: the provider and the kubelet's limit.
 * @returns One message per refusal.
 */
export function isolationRefusals(
  values: Pick<SandboxSettingValues, 'sandboxes.isolation' | 'sandboxes.pidsLimit'>,
  config: Pick<AppConfig, 'sandbox'>,
): string[] {
  if (config.sandbox.provider !== 'kubernetes' || values['sandboxes.isolation'] !== 'hardened') {
    return [];
  }
  const pod = config.sandbox.kubernetes.podPidsLimit;
  const pids = values['sandboxes.pidsLimit'];
  if (pod === undefined) {
    return [
      'Hardened sandboxes on Kubernetes need ORCH_KUBERNETES_POD_PIDS_LIMIT, the podPidsLimit of the kubelet on sandbox nodes.',
    ];
  }
  return pod > pids
    ? [
        `Hardened sandboxes on Kubernetes need the processes in one sandbox (${String(pids)}) to be at least the kubelet podPidsLimit (${String(pod)}).`,
      ]
    : [];
}

/**
 * Lists why the provider could not apply a starting CPU: Kubernetes counts
 * CPU in millicores, so less than 0.001 vCPU would be `0m`, the rule the
 * configuration applied to `ORCH_SANDBOX_CPUS`. Docker takes fractions.
 * @param values - The settings after the change.
 * @param config - The configuration: the provider.
 * @returns One message per refusal.
 */
export function startingCpuRefusals(
  values: Pick<SandboxSettingValues, 'sandboxes.defaultCpus'>,
  config: Pick<AppConfig, 'sandbox'>,
): string[] {
  return config.sandbox.provider === 'kubernetes' && values['sandboxes.defaultCpus'] < 0.001
    ? ['Kubernetes counts CPU in millicores: a sandbox starts with at least 0.001 vCPU.']
    : [];
}

/**
 * Refuses hardened isolation the sandbox provider cannot run, before a save:
 * the check the server runs at start-up (Docker: seccomp). Call it before
 * the save's transaction: it asks the engine, and no lock should be held
 * while it does.
 * @param update - The settings being saved.
 * @param provider - The sandbox provider.
 * @throws HttpException 400 `sandbox_isolation_unsupported` with the provider's reason.
 */
export async function requireIsolationPrerequisites(
  update: SandboxSettingsUpdate,
  provider: Pick<SandboxProvider, 'checkPrerequisites'>,
): Promise<void> {
  if (update['sandboxes.isolation'] !== 'hardened') return;
  try {
    await provider.checkPrerequisites?.('hardened');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw apiError(400, `Hardened isolation is not available: ${reason}`, {
      code: 'sandbox_isolation_unsupported',
    });
  }
}

/**
 * Writes sandbox settings saved on Settings › Sandboxes, after checking them
 * against each other and the provider. Values equal to the current ones are
 * not written. The caller records the `settings.update` audit event in the
 * same transaction (`AdminSandboxesService.saveSettings`).
 * @param tx - The save's transaction; the settings lock is taken here.
 * @param config - The configuration, for the environment's values before the import.
 * @param user - The administrator saving.
 * @param update - The settings to change.
 * @returns The settings that changed.
 * @throws HttpException 400 `sandbox_settings_invalid` when the largest sandbox would be below the starting size
 *   or, on Kubernetes, the starting CPU below one millicore; 400 `sandbox_isolation_unsupported` when
 *   Kubernetes cannot run hardened sandboxes with these settings.
 */
export async function writeSandboxSettings(
  tx: Tx,
  config: AppConfig,
  user: Pick<Me, 'id'>,
  update: SandboxSettingsUpdate,
): Promise<SandboxSettingKey[]> {
  await lockInstallationSettings(tx);
  const current = pick((await readEffective(tx, config)).values);
  const next: SandboxSettingValues = { ...current, ...update };
  const refusals = sandboxSettingsRefusals(next);
  if (refusals.length > 0) {
    throw apiError(400, refusals.join(' '), { code: 'sandbox_settings_invalid' });
  }
  if ('sandboxes.defaultCpus' in update) {
    const tooSmall = startingCpuRefusals(next, config);
    if (tooSmall.length > 0) {
      throw apiError(400, tooSmall.join(' '), { code: 'sandbox_settings_invalid' });
    }
  }
  // Only a change of isolation or processes is checked: a save of another
  // card must not fail on what the environment changed meanwhile.
  if ('sandboxes.isolation' in update || 'sandboxes.pidsLimit' in update) {
    const unsupported = isolationRefusals(next, config);
    if (unsupported.length > 0) {
      throw apiError(400, unsupported.join(' '), { code: 'sandbox_isolation_unsupported' });
    }
  }
  const changed = SANDBOX_SETTING_KEYS.filter(
    (key) => key in update && !sameSettingValue(current[key], next[key]),
  );
  for (const key of changed) {
    await writeInstallationSetting(tx, key, next[key] as never, user.id);
  }
  return changed;
}

/**
 * Puts the size tiers saved on Settings › Sandboxes into a policy, keeping
 * every other field, the disk and process caps included, as stored.
 *
 * @remarks
 * Called by `OrganizationPoliciesService.replace` on the policy it read in
 * its transaction, so a change another administrator made meanwhile to
 * another field is kept.
 * @param policy - The stored policy.
 * @param size - The three tiers; a tier or resource left out inherits.
 * @returns The policy to save.
 * @throws HttpException 400 `invalid_sandbox_size` when the tiers are out of order.
 */
export function withSandboxSize(
  policy: OrganizationPolicy,
  size: SandboxSizeUpdate,
): OrganizationPolicy {
  const { sandboxResources, ...rest } = policy;
  const limits: Record<string, SandboxComputeTier | number> = {};
  for (const [field, value] of Object.entries(sandboxResources ?? {})) {
    if (!(SANDBOX_RESOURCE_TIERS as readonly string[]).includes(field)) limits[field] = value;
  }
  for (const tier of SANDBOX_RESOURCE_TIERS) {
    const value = size[tier];
    if (value !== undefined && Object.keys(value).length > 0) limits[tier] = value;
  }
  const parsed = SandboxResourceLimitsSchema.safeParse(limits);
  if (!parsed.success) {
    throw apiError(400, parsed.error.issues[0]?.message ?? 'Invalid sandbox size', {
      code: 'invalid_sandbox_size',
    });
  }
  return Object.keys(parsed.data).length === 0 ? rest : { ...rest, sandboxResources: parsed.data };
}
