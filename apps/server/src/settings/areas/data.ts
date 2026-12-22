import type { InstallationSettingsArea } from './area.js';

/**
 * Data settings: storage limits and retention periods. Served from the store
 * (`data-lifecycle/installation-data.ts` reads it): the environment was
 * imported one last time, and an organization's own retention period
 * replaces the imported default instead of being capped by it.
 */
export const dataArea: InstallationSettingsArea<'data'> = {
  area: 'data',
  servedFromStore: true,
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
