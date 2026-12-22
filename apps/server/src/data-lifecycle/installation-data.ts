import { BadRequestException } from '@nestjs/common';
import {
  INSTALLATION_DATA_SETTING_KEYS,
  installationSettingDefinition,
  type InstallationDataSettingKey,
  type InstallationDataSettings,
  type InstallationDataUpdate,
  type InstallationSettings,
} from '@app/protocol';
import type { DbOrTx, Tx } from '../db/database.js';
import {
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
 * Reads the data settings from the store, the only place that decides them
 * (the data area is served from the store, `settings/areas/data.ts`).
 *
 * @remarks
 * Nothing is cached: a value saved in the app applies to the next write or
 * the next retention sweep. A caller that also reads other rows in one view
 * passes its transaction.
 * @param db - Database or transaction for the read.
 * @returns The value of each data setting, its default when nothing is stored.
 */
export async function readDataSettings(db: DbOrTx): Promise<DataSettingValues> {
  const { values } = await readInstallationSettings(db);
  return Object.fromEntries(
    INSTALLATION_DATA_SETTING_KEYS.map((key) => [key, values[key]]),
  ) as DataSettingValues;
}

/**
 * Reads the installation's default retention of per-request model usage
 * (Data › Retention › Installation defaults › Usage).
 * @param db - Database or transaction for the read.
 * @returns Days; an organization's own usage period replaces it.
 */
export async function readUsageRetentionDays(db: DbOrTx): Promise<number> {
  return (await readDataSettings(db))['data.usageRetentionDays'];
}

/**
 * Reads the bytes of history one session may store (Data › Storage limits ›
 * History per session).
 * @param db - Database or transaction for the read.
 * @returns The limit, in bytes.
 */
export async function readSessionHistoryBytes(db: DbOrTx): Promise<number> {
  return (await readDataSettings(db))['data.sessionHistoryBytes'];
}

/**
 * Reads the byte limits of the file store: per session and for the whole
 * store (Data › Storage limits).
 * @param db - Database or transaction for the read.
 * @returns The limits, in bytes.
 */
export async function readBlobQuotas(
  db: DbOrTx,
): Promise<{ maxSessionBytes: number; maxStoreBytes: number }> {
  const settings = await readDataSettings(db);
  return {
    maxSessionBytes: settings['data.sessionFileBytes'],
    maxStoreBytes: settings['data.fileStoreBytes'],
  };
}

/**
 * Reads the data settings with where each value comes from, for the Data
 * page of the instance administrator.
 * @param db - Database or transaction for the read.
 * @returns Value, default and source of each data setting.
 */
export async function readDataSettingsView(db: DbOrTx): Promise<InstallationDataSettings> {
  const { values, stored, invalid } = await readInstallationSettings(db);
  const settings = Object.fromEntries(
    INSTALLATION_DATA_SETTING_KEYS.map((key) => {
      const row = invalid.includes(key) ? undefined : stored.get(key);
      return [
        key,
        {
          value: values[key],
          defaultValue: installationSettingDefinition(key).defaultValue,
          source: row?.source ?? 'default',
        },
      ];
    }),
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
 * @throws BadRequestException when a value is outside its setting's range.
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
    if (!installationSettingDefinition(key).schema.safeParse(value).success) {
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
