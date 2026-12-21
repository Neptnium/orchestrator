import type { InstallationSettingsArea } from './area.js';

/** Data settings: storage limits and retention periods. */
export const dataArea: InstallationSettingsArea<'data'> = {
  area: 'data',
  servedFromStore: false,
  fromConfig: (config) => ({
    'data.sessionHistoryBytes': config.history.maxSessionBytes,
    'data.sessionFileBytes': config.blob.maxSessionBytes,
    'data.fileStoreBytes': config.blob.maxStoreBytes,
    'data.attachmentBytesPerUser': config.attachments.maxUserTotalBytes,
    'data.attachmentRetentionHours': config.attachments.referencedTtlHours,
    'data.auditRetentionDays': config.audit.retentionDays,
    'data.usageRetentionDays': config.modelGateway.usageRetentionDays,
  }),
};
