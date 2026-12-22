import {
  formatSandboxMemory,
  INSTALLATION_SETTINGS,
  type InstallationSettings,
  type Me,
  SANDBOX_SETTING_KEYS,
  type SandboxComputeLimits,
  type SandboxProfile,
  type SandboxSettingKey,
  type SandboxSettingOrigin,
  type SandboxSettingsUpdate,
  type SandboxSettingsView,
  type SandboxSettingValues,
} from '@app/protocol';
import { type AuditOrigin, insertAuditEvent, userActor } from '../audit/audit-record.js';
import { apiError } from '../common/api-error.js';
import type { JsonLogger } from '../common/logger.js';
import type { AppConfig } from '../config/config.js';
import type { Db, DbOrTx } from '../db/database.js';
import {
  type InstallationSettingsSnapshot,
  lockInstallationSettings,
  readInstallationSettings,
  sameSettingValue,
  writeInstallationSetting,
} from '../settings/installation-settings-store.js';
import { environmentSettings } from '../settings/areas/index.js';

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

/**
 * Reads the installation's sandbox settings from the store.
 *
 * @remarks
 * Nothing is cached: Postgres is the source of truth, and a value saved on
 * Settings › Sandboxes applies to the next read on every server. Pass the
 * transaction when the settings must agree with other rows read in it.
 * @param db - Database or transaction for the read.
 * @returns The sandbox settings.
 */
export async function readSandboxSettings(db: DbOrTx): Promise<SandboxSettings> {
  return sandboxSettingsFrom((await readInstallationSettings(db)).values);
}

/**
 * Reads the sandbox settings while the server starts, never failing the start.
 *
 * @remarks
 * A start must not stop on the settings store (`docs/settings-store.md`):
 * when it cannot be read, the environment's values apply, as they do when
 * the import fails, and a warning says so. Only start-time decisions use
 * this (the isolation check, the job workers' concurrency); every other
 * reader reads the store when it needs a value.
 * @param db - Database.
 * @param config - The configuration, whose environment values are the fallback.
 * @param logger - Receives the warning.
 * @returns The sandbox settings.
 */
export async function readSandboxSettingsAtStart(
  db: DbOrTx,
  config: AppConfig,
  logger: JsonLogger,
): Promise<SandboxSettings> {
  try {
    return await readSandboxSettings(db);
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
  snapshot: InstallationSettingsSnapshot,
  provider: string,
  canManage: boolean,
): SandboxSettingsView {
  const origins = {} as Record<SandboxSettingKey, SandboxSettingOrigin>;
  const variables = {} as Record<SandboxSettingKey, string>;
  for (const key of SANDBOX_SETTING_KEYS) {
    // A refused row reads as its default, and is shown as one.
    const row = snapshot.invalid.includes(key) ? undefined : snapshot.stored.get(key);
    origins[key] = row?.source ?? 'default';
    variables[key] = INSTALLATION_SETTINGS[key].legacyVariable;
  }
  return {
    values: pick(snapshot.values),
    origins,
    variables,
    ceiling: sandboxSettingsFrom(snapshot.values).resourceMax,
    provider,
    canManage,
  };
}

/**
 * Reads the sandbox settings as Settings › Sandboxes shows them.
 * @param db - Database.
 * @param provider - The sandbox provider's name.
 * @param canManage - Whether the caller may save them (an instance administrator).
 * @returns Each value with where it comes from, and the resolved ceiling.
 */
export async function sandboxSettingsView(
  db: DbOrTx,
  provider: string,
  canManage: boolean,
): Promise<SandboxSettingsView> {
  return view(await readInstallationSettings(db), provider, canManage);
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
 * Saves sandbox settings from Settings › Sandboxes and records one
 * `settings.update` audit event naming the changed settings, in the same
 * transaction. Values equal to the current ones are not written.
 *
 * @remarks
 * The route authorizes the caller (an instance administrator). The values
 * apply to the next read on every server: nothing is cached.
 * @param db - Database.
 * @param user - The administrator saving.
 * @param update - The settings to change.
 * @param origin - Where the request came from, for the audit log.
 * @param provider - The sandbox provider's name, for the answer.
 * @returns The settings after the change.
 * @throws HttpException 400 `sandbox_settings_invalid` when the largest sandbox would be below the starting size.
 */
export async function saveSandboxSettings(
  db: Db,
  user: Pick<Me, 'id' | 'email'>,
  update: SandboxSettingsUpdate,
  origin: AuditOrigin,
  provider: string,
): Promise<SandboxSettingsView> {
  return db.transaction().execute(async (tx) => {
    await lockInstallationSettings(tx);
    const current = pick((await readInstallationSettings(tx)).values);
    const next: SandboxSettingValues = { ...current, ...update };
    const refusals = sandboxSettingsRefusals(next);
    if (refusals.length > 0) {
      throw apiError(400, refusals.join(' '), { code: 'sandbox_settings_invalid' });
    }
    const changed = SANDBOX_SETTING_KEYS.filter(
      (key) => key in update && !sameSettingValue(current[key], next[key]),
    );
    for (const key of changed) {
      await writeInstallationSetting(tx, key, next[key] as never, user.id);
    }
    if (changed.length > 0) {
      await insertAuditEvent(tx, {
        action: 'settings.update',
        actor: userActor(user),
        target: { kind: 'instance', id: null },
        outcome: 'success',
        origin,
        metadata: { settings: changed },
      });
    }
    return view(await readInstallationSettings(tx), provider, true);
  });
}
