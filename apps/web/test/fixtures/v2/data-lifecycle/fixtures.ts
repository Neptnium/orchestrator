import {
  DataSettingsSchema,
  INSTALLATION_DATA_SETTING_KEYS,
  INSTALLATION_DATA_SETTINGS_API_PATH,
  InstallationDataSettingsSchema,
  InstallationDataUpdateSchema,
  type DataSettings,
  type InstallationDataSettings,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions } from '../contracts.ts';
import { error, json, noContent } from '../responses.ts';
import {
  defaultInstallationData,
  importedInstallationData,
  inheritingOrganizationData,
  longOrganizationData,
  organizationData,
} from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /**
     * The organization's Data settings: `set` (two periods set, the default),
     * `inherit` (every period inherited), `long` (the longest values and
     * exports) or `error` (the read fails).
     */
    dataLifecycle?: 'set' | 'inherit' | 'long' | 'error';
    /**
     * The installation's data settings: `imported` (the default) or
     * `defaults`, or `error` (the read fails). Kept across saves.
     */
    installationData?: InstallationDataSettings | 'defaults' | 'error';
  }
}

function organizationSettings(options: Readonly<MockApiOptions>): DataSettings {
  const data =
    options.dataLifecycle === 'inherit'
      ? inheritingOrganizationData
      : options.dataLifecycle === 'long'
        ? longOrganizationData
        : organizationData;
  const saved = options.installationData;
  if (typeof saved !== 'object') return data;
  // After a save, the inherited defaults are the installation's new values.
  return {
    ...data,
    retentionDefaults: {
      attachmentHours: saved.settings['data.attachmentRetentionHours'].value,
      auditDays: saved.settings['data.auditRetentionDays'].value,
      usageDays: saved.settings['data.usageRetentionDays'].value,
    },
  };
}

function installation(options: Readonly<MockApiOptions>): InstallationDataSettings {
  const state = options.installationData;
  if (state === 'defaults') return defaultInstallationData;
  if (state === undefined || state === 'error') return importedInstallationData;
  return state;
}

export default {
  routes: [
    {
      method: 'GET',
      path: /^\/api\/organizations\/[^/]+\/data$/,
      respond: (_request, options) =>
        options.dataLifecycle === 'error'
          ? error(500, 'Internal Server Error', 'Data settings are unavailable')
          : json(200, organizationSettings(options)),
    },
    {
      method: 'PUT',
      path: /^\/api\/organizations\/[^/]+\/data\/retention$/,
      respond: () => noContent(),
    },
    {
      method: 'GET',
      path: INSTALLATION_DATA_SETTINGS_API_PATH,
      respond: (_request, options) =>
        options.installationData === 'error'
          ? error(500, 'Internal Server Error', 'Installation settings are unavailable')
          : json(200, installation(options)),
    },
    {
      method: 'PUT',
      path: INSTALLATION_DATA_SETTINGS_API_PATH,
      respond: (request, options) => {
        const update = InstallationDataUpdateSchema.safeParse(request.body);
        if (!update.success) return error(400, 'Bad Request', update.error.message);
        const settings = { ...installation(options).settings };
        for (const key of INSTALLATION_DATA_SETTING_KEYS) {
          const value = update.data[key];
          if (value === undefined) continue;
          const current = settings[key];
          settings[key] =
            value === null
              ? { ...current, value: current.defaultValue, source: 'default' }
              : { ...current, value, source: 'user' };
        }
        return json(200, { settings });
      },
      update: (response) =>
        response.status === 200
          ? { installationData: InstallationDataSettingsSchema.parse(JSON.parse(response.body)) }
          : {},
    },
  ],
  samples: [
    { name: 'organization data settings', schema: DataSettingsSchema, value: organizationData },
    {
      name: 'inheriting organization data settings',
      schema: DataSettingsSchema,
      value: inheritingOrganizationData,
    },
    {
      name: 'long organization data settings',
      schema: DataSettingsSchema,
      value: longOrganizationData,
    },
    {
      name: 'default installation data settings',
      schema: InstallationDataSettingsSchema,
      value: defaultInstallationData,
    },
    {
      name: 'imported installation data settings',
      schema: InstallationDataSettingsSchema,
      value: importedInstallationData,
    },
  ],
} satisfies FixtureContribution;
