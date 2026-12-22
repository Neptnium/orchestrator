import type { DataSettings, InstallationDataSettings } from '@app/protocol';
import { fixtureId, fixtureTime } from '../shared/ids.ts';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** An installation that never changed a data setting: every built-in default. */
export const defaultInstallationData: InstallationDataSettings = {
  settings: {
    'data.sessionHistoryBytes': { value: 64 * MIB, defaultValue: 64 * MIB, source: 'default' },
    'data.sessionFileBytes': { value: 512 * MIB, defaultValue: 512 * MIB, source: 'default' },
    'data.fileStoreBytes': { value: 8 * GIB, defaultValue: 8 * GIB, source: 'default' },
    'data.attachmentBytesPerUser': { value: 2 * GIB, defaultValue: 2 * GIB, source: 'default' },
    'data.attachmentRetentionHours': { value: 0, defaultValue: 0, source: 'default' },
    'data.auditRetentionDays': { value: 0, defaultValue: 0, source: 'default' },
    'data.usageRetentionDays': { value: 400, defaultValue: 400, source: 'default' },
  },
};

/**
 * An existing installation whose operator had set the variables: three
 * imported from the environment, one saved in the app since.
 */
export const importedInstallationData: InstallationDataSettings = {
  settings: {
    ...defaultInstallationData.settings,
    'data.sessionHistoryBytes': { value: 32 * MIB, defaultValue: 64 * MIB, source: 'user' },
    'data.fileStoreBytes': { value: 20 * GIB, defaultValue: 8 * GIB, source: 'imported' },
    'data.attachmentRetentionHours': { value: 168, defaultValue: 0, source: 'imported' },
    'data.auditRetentionDays': { value: 90, defaultValue: 0, source: 'imported' },
  },
};

/** An organization that set two periods and inherits the three others. */
export const organizationData: DataSettings = {
  deleteAt: null,
  retention: { sessions: 30, attachments: null, artifacts: null, audit: 365, usage: null },
  retentionDefaults: { attachmentHours: 168, auditDays: 90, usageDays: 400 },
  exports: [],
};

/** An organization that inherits every period of an installation that sets none. */
export const inheritingOrganizationData: DataSettings = {
  deleteAt: null,
  retention: { sessions: null, attachments: null, artifacts: null, audit: null, usage: null },
  retentionDefaults: { attachmentHours: 0, auditDays: 0, usageDays: 400 },
  exports: [],
};

/** The longest values the fields take, and a full export list. */
export const longOrganizationData: DataSettings = {
  deleteAt: null,
  retention: { sessions: 36_500, attachments: 36_500, artifacts: 36_500, audit: 36_500, usage: 1 },
  retentionDefaults: { attachmentHours: 36, auditDays: 36_500, usageDays: 36_500 },
  exports: [
    {
      id: fixtureId(112, 1),
      status: 'ready',
      createdAt: fixtureTime(10),
      expiresAt: fixtureTime(70),
    },
    { id: fixtureId(112, 2), status: 'downloaded', createdAt: fixtureTime(5), expiresAt: null },
    { id: fixtureId(112, 3), status: 'failed', createdAt: fixtureTime(1), expiresAt: null },
  ],
};
