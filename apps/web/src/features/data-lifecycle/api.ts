import {
  DataDownloadSchema,
  DataExportSchema,
  DataSettingsSchema,
  organizationPath,
  type DataRetention,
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
  schedule: (id: string | null) => apiVoid('PUT', `${path(id)}/deletion`, { confirm: true }),
  cancel: (id: string | null) => apiVoid('DELETE', `${path(id)}/deletion`),
  request: (id: string | null) => apiJson('POST', `${path(id)}/exports`, DataExportSchema),
  link: (id: string | null, exportId: string) =>
    apiJson('POST', `${path(id)}/exports/${exportId}/link`, DataDownloadSchema),
};
