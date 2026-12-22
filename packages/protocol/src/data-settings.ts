import { z } from 'zod';
import {
  INSTALLATION_SETTING_SOURCES,
  type InstallationSettingKeyOf,
} from './installation-settings.js';

/** Route of the installation's data settings (Settings › Data, instance administrator). */
export const INSTALLATION_DATA_SETTINGS_API_PATH = '/api/settings/data';

/**
 * The settings of the data area, in the order of the Data page: the four
 * storage limits, then the three retention defaults organizations inherit.
 */
export const INSTALLATION_DATA_SETTING_KEYS = [
  'data.sessionHistoryBytes',
  'data.sessionFileBytes',
  'data.fileStoreBytes',
  'data.attachmentBytesPerUser',
  'data.attachmentRetentionHours',
  'data.auditRetentionDays',
  'data.usageRetentionDays',
] as const satisfies readonly InstallationSettingKeyOf<'data'>[];

/** One of {@link INSTALLATION_DATA_SETTING_KEYS}. */
export type InstallationDataSettingKey = (typeof INSTALLATION_DATA_SETTING_KEYS)[number];

const DataSettingKeySchema = z.enum(INSTALLATION_DATA_SETTING_KEYS);

/**
 * One data setting as the instance administrator sees it: the value in
 * effect, the built-in default, and where the value comes from (`default`
 * when nothing is stored).
 */
export const InstallationDataSettingSchema = z.object({
  value: z.number().int(),
  defaultValue: z.number().int(),
  source: z.enum(['default', ...INSTALLATION_SETTING_SOURCES]),
});

/** One data setting with its default and source. */
export type InstallationDataSetting = z.infer<typeof InstallationDataSettingSchema>;

/** Answer of `GET` and `PUT /api/settings/data`: every data setting. */
export const InstallationDataSettingsSchema = z.object({
  settings: z.record(DataSettingKeySchema, InstallationDataSettingSchema),
});

/** Every data setting with its default and source. */
export type InstallationDataSettings = z.infer<typeof InstallationDataSettingsSchema>;

/**
 * Body of `PUT /api/settings/data`: the settings to change, each a whole
 * number in the setting's unit (bytes, hours, days) or null for its built-in
 * default. The server checks each value against the setting's schema.
 */
export const InstallationDataUpdateSchema = z.partialRecord(
  DataSettingKeySchema,
  z.number().int().nullable(),
);

/** Body of `PUT /api/settings/data`. */
export type InstallationDataUpdate = z.infer<typeof InstallationDataUpdateSchema>;
