import {
  DataDownloadSchema,
  DataExportSchema,
  DataSettingsSchema,
  INSTALLATION_DATA_SETTINGS_API_PATH,
  InstallationDataSettingsSchema,
  organizationPath,
  type DataRetention,
  type InstallationDataUpdate,
} from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

function path(organizationId: string | null): string {
  return `${organizationId === null ? '/api/auth/me' : organizationPath(organizationId)}/data`;
}

/** Validated browser requests for lifecycle settings and archives. */
export const lifecycleApi = {
  settings: (id: string | null, signal?: AbortSignal) =>
    apiJson('GET', path(id), DataSettingsSchema, undefined, signal),
  retention: (id: string, policy: DataRetention) => apiVoid('PUT', `${path(id)}/retention`, policy),
  schedule: () => apiVoid('PUT', `${path(null)}/deletion`, { confirm: true }),
  cancel: () => apiVoid('DELETE', `${path(null)}/deletion`),
  request: (id: string | null) => apiJson('POST', `${path(id)}/exports`, DataExportSchema),
  link: (id: string | null, exportId: string) =>
    apiJson('POST', `${path(id)}/exports/${exportId}/link`, DataDownloadSchema),
  installation: (signal?: AbortSignal) =>
    apiJson(
      'GET',
      INSTALLATION_DATA_SETTINGS_API_PATH,
      InstallationDataSettingsSchema,
      undefined,
      signal,
    ),
  updateInstallation: (update: InstallationDataUpdate) =>
    apiJson('PUT', INSTALLATION_DATA_SETTINGS_API_PATH, InstallationDataSettingsSchema, update),
};
