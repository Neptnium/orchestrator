import { BadRequestException } from '@nestjs/common';
import {
  INSTALLATION_DATA_SETTING_KEYS,
  installationSettingDefinition,
  type InstallationDataSettingKey,
  type InstallationDataSettings,
  type InstallationDataUpdate,
  type InstallationSettings,
  type InstallationSettingSource,
} from '@app/protocol';
import type { AppConfig } from '../config/config.js';
import type { DbOrTx, Tx } from '../db/database.js';
import { dataArea } from '../settings/areas/data.js';
import {
  type InstallationSettingsSnapshot,
  readInstallationSettings,
  resetInstallationSetting,
  writeInstallationSetting,
} from '../settings/installation-settings-store.js';

/**
 * The values of the data area of the installation settings: the storage
 * limits and the retention defaults every organization inherits.
 */
export type DataSettingValues = Pick<InstallationSettings, InstallationDataSettingKey>;

/**
 * Largest retention the sweeps can apply: PostgreSQL's `make_interval` takes
 * a 32-bit integer, and the organization periods stop at 100 years too.
 */
const RETENTION_LIMITS: Partial<Record<InstallationDataSettingKey, number>> = {
  'data.attachmentRetentionHours': 36_500 * 24,
  'data.auditRetentionDays': 36_500,
  'data.usageRetentionDays': 36_500,
};

interface Resolved {
  value: number;
  source: InstallationSettingSource | 'default';
}

/**
 * Resolves each data setting from one read of the store.
 *
 * @remarks
 * Once the data area is marked as imported, the store decides. Until then
 * (the first import of this build has not committed: it failed, or waits for
 * the next start) the environment stays in effect, as the import's contract
 * says (docs/settings-store.md), except for a value an administrator saved in
 * the app or that an import already took, which the import never overwrites.
 * Reading the built-in default instead could delete data earlier than the
 * variable allowed.
 * @param db - Database or transaction for the read.
 * @param config - The validated configuration, whose values hold until the import.
 * @returns The value and source of each data setting.
 */
async function resolveDataSettings(
  db: DbOrTx,
  config: AppConfig,
): Promise<Record<InstallationDataSettingKey, Resolved>> {
  const snapshot: InstallationSettingsSnapshot = await readInstallationSettings(db);
  const imported =
    (await db
      .selectFrom('installation_settings_imports')
      .select('area')
      .where('area', '=', 'data')
      .executeTakeFirst()) !== undefined;
  const environment = imported ? null : dataArea.fromConfig(config);
  return Object.fromEntries(
    INSTALLATION_DATA_SETTING_KEYS.map((key): [InstallationDataSettingKey, Resolved] => {
      const row = snapshot.invalid.includes(key) ? undefined : snapshot.stored.get(key);
      if (environment === null || (row !== undefined && row.source !== 'environment')) {
        return [key, { value: snapshot.values[key], source: row?.source ?? 'default' }];
      }
      const value = environment[key];
      const builtIn = installationSettingDefinition(key).defaultValue;
      return [key, { value, source: value === builtIn ? 'default' : 'environment' }];
    }),
  ) as Record<InstallationDataSettingKey, Resolved>;
}

/**
 * Reads the data settings (the data area is served from the store,
 * `settings/areas/data.ts`).
 *
 * @remarks
 * Nothing is cached: a value saved in the app applies to the next write or
 * the next retention sweep. A caller that also reads other rows in one view
 * passes its transaction. Until the area's first import commits, the
 * environment's values hold (see `resolveDataSettings`).
 * @param db - Database or transaction for the read.
 * @param config - The validated configuration, whose values hold until the import.
 * @returns The value of each data setting.
 */
export async function readDataSettings(db: DbOrTx, config: AppConfig): Promise<DataSettingValues> {
  const resolved = await resolveDataSettings(db, config);
  return Object.fromEntries(
    INSTALLATION_DATA_SETTING_KEYS.map((key) => [key, resolved[key].value]),
  ) as DataSettingValues;
}

/**
 * Reads the installation's default retention of per-request model usage
 * (Data › Retention › Installation defaults › Usage).
 * @param db - Database or transaction for the read.
 * @param config - The validated configuration, whose value holds until the import.
 * @returns Days; an organization's own usage period replaces it.
 */
export async function readUsageRetentionDays(db: DbOrTx, config: AppConfig): Promise<number> {
  return (await readDataSettings(db, config))['data.usageRetentionDays'];
}

/**
 * Reads the bytes of history one session may store (Data › Storage limits ›
 * History per session).
 * @param db - Database or transaction for the read.
 * @param config - The validated configuration, whose value holds until the import.
 * @returns The limit, in bytes.
 */
export async function readSessionHistoryBytes(db: DbOrTx, config: AppConfig): Promise<number> {
  return (await readDataSettings(db, config))['data.sessionHistoryBytes'];
}

/**
 * Reads the byte limits of the file store: per session and for the whole
 * store (Data › Storage limits).
 * @param db - Database or transaction for the read.
 * @param config - The validated configuration, whose values hold until the import.
 * @returns The limits, in bytes.
 */
export async function readBlobQuotas(
  db: DbOrTx,
  config: AppConfig,
): Promise<{ maxSessionBytes: number; maxStoreBytes: number }> {
  const settings = await readDataSettings(db, config);
  return {
    maxSessionBytes: settings['data.sessionFileBytes'],
    maxStoreBytes: settings['data.fileStoreBytes'],
  };
}

/**
 * Reads the data settings with where each value comes from, for the Data
 * page of the instance administrator.
 * @param db - Database or transaction for the read.
 * @param config - The validated configuration, whose values hold until the import.
 * @returns Value, default and source of each data setting.
 */
export async function readDataSettingsView(
  db: DbOrTx,
  config: AppConfig,
): Promise<InstallationDataSettings> {
  const resolved = await resolveDataSettings(db, config);
  const settings = Object.fromEntries(
    INSTALLATION_DATA_SETTING_KEYS.map((key) => [
      key,
      { ...resolved[key], defaultValue: installationSettingDefinition(key).defaultValue },
    ]),
  ) as InstallationDataSettings['settings'];
  return { settings };
}

/**
 * Saves data settings from the app: a number replaces the value, null puts
 * the setting back to its default. The caller checks the permission and
 * records the `settings.update` audit event in the same transaction.
 *
 * @param tx - Transaction of the save and its audit event.
 * @param update - The settings to change.
 * @param userId - The administrator saving them.
 * @returns The settings changed, in registry order.
 * @throws BadRequestException when a value is outside its setting's range,
 *   or a retention is longer than 100 years (what the sweeps can apply).
 */
export async function writeDataSettings(
  tx: Tx,
  update: InstallationDataUpdate,
  userId: string,
): Promise<InstallationDataSettingKey[]> {
  const keys = INSTALLATION_DATA_SETTING_KEYS.filter((key) => update[key] !== undefined);
  for (const key of keys) {
    const value = update[key];
    if (value === null || value === undefined) continue;
    const limit = RETENTION_LIMITS[key];
    if (
      !installationSettingDefinition(key).schema.safeParse(value).success ||
      (limit !== undefined && value > limit)
    ) {
      throw new BadRequestException(`${key} is out of range`);
    }
  }
  for (const key of keys) {
    const value = update[key];
    if (value === null) await resetInstallationSetting(tx, key);
    else if (value !== undefined) await writeInstallationSetting(tx, key, value, userId);
  }
  return keys;
}
