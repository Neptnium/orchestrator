import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';

/** The personal Data settings page. */
export const ACCOUNT_DATA_SETTINGS_PATH = '/settings/data';

/** The current organization's Data settings page. */
export const ORGANIZATION_DATA_SETTINGS_PATH = '/settings/organization/data';

/** Days allowed to cancel an account or organization deletion. */
export const DATA_DELETION_GRACE_DAYS = 7;

const retentionDays = z.number().int().min(1).max(36500).nullable();

/**
 * Organization retention periods in days. Null inherits the installation's
 * default (Settings › Data › Retention); no installation value caps a period.
 */
export const DataRetentionSchema = z
  .object({
    sessions: retentionDays,
    attachments: retentionDays,
    artifacts: retentionDays,
    audit: retentionDays,
    usage: retentionDays,
  })
  .strict();

/** Organization retention periods in days. */
export type DataRetention = z.infer<typeof DataRetentionSchema>;

/** A background export and the state of its single-use download. */
export const DataExportSchema = z.object({
  id: IdSchema,
  status: z.enum(['pending', 'ready', 'downloaded', 'expired', 'failed']),
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema.nullable(),
});

/** Public status of an export requested by the caller. */
export type DataExport = z.infer<typeof DataExportSchema>;

/** The account or organization data settings visible to the caller. */
export const DataSettingsSchema = z.object({
  deleteAt: TimestampSchema.nullable(),
  retention: DataRetentionSchema.nullable(),
  /**
   * The installation's retention defaults an empty organization period
   * inherits, zero keeping the data; absent on the personal page.
   */
  retentionDefaults: z
    .object({
      attachmentHours: z.number().int().min(0),
      auditDays: z.number().int().min(0),
      usageDays: z.number().int().min(1),
    })
    .optional(),
  /**
   * Deprecated, always null: the installation no longer caps the audit
   * period. Kept one release for pages loaded before the upgrade.
   */
  auditMaximumDays: retentionDays.optional(),
  exports: z.array(DataExportSchema),
});

/** Account or organization data settings. */
export type DataSettings = z.infer<typeof DataSettingsSchema>;

/** A signed single-use download URL and its deadline. */
export const DataDownloadSchema = z.object({
  url: z.string().startsWith('/api/auth/me/data/downloads/'),
  expiresAt: TimestampSchema,
});

/** A signed single-use download URL and its deadline. */
export type DataDownload = z.infer<typeof DataDownloadSchema>;

/** Explicit confirmation for a destructive lifecycle request. */
export const ConfirmDataDeletionSchema = z.object({ confirm: z.literal(true) }).strict();
