import type {
  InstallationSettings,
  SandboxComputeLimits,
  SandboxProfile,
} from '@app/protocol';
import type { DbOrTx } from '../db/database.js';
import { readInstallationSettings } from '../settings/installation-settings-store.js';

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
