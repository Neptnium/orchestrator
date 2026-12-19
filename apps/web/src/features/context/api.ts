import {
  ContextDocumentListSchema,
  ContextDocumentSchema,
  contextPath,
  ContextVersionListSchema,
  ContextVersionSchema,
  type ContextDocument,
  type ContextDocumentInput,
  type ContextDocumentList,
  type ContextVersion,
  type ContextVersionList,
} from '@app/protocol';
import { apiJson, apiVoid } from '../../lib/http';

/*
 * The organization context routes of the REST API (docs/context.md).
 */

/**
 * `GET /api/organizations/:id/context`.
 *
 * @param organizationId - Organization.
 * @param signal - Cancels the request.
 * @returns The documents the caller may see.
 */
export function fetchContextDocuments(
  organizationId: string,
  signal?: AbortSignal,
): Promise<ContextDocumentList> {
  return apiJson('GET', contextPath(organizationId), ContextDocumentListSchema, undefined, signal);
}

/**
 * `GET /api/organizations/:id/context/:documentId`.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @param signal - Cancels the request.
 * @returns The document with its body.
 */
export function fetchContextDocument(
  organizationId: string,
  documentId: string,
  signal?: AbortSignal,
): Promise<ContextDocument> {
  return apiJson(
    'GET',
    contextPath(organizationId, documentId),
    ContextDocumentSchema,
    undefined,
    signal,
  );
}

/**
 * `POST /api/organizations/:id/context`.
 *
 * @param organizationId - Organization.
 * @param input - Document.
 * @returns The document.
 */
export function createContextDocument(
  organizationId: string,
  input: ContextDocumentInput,
): Promise<ContextDocument> {
  return apiJson('POST', contextPath(organizationId), ContextDocumentSchema, input);
}

/**
 * `PUT /api/organizations/:id/context/:documentId`.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @param document - The whole document.
 * @param expectedVersion - The version it was edited from.
 * @returns The document.
 */
export function updateContextDocument(
  organizationId: string,
  documentId: string,
  document: ContextDocumentInput,
  expectedVersion: number,
): Promise<ContextDocument> {
  return apiJson('PUT', contextPath(organizationId, documentId), ContextDocumentSchema, {
    document,
    expectedVersion,
  });
}

/**
 * `DELETE /api/organizations/:id/context/:documentId`.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @returns Resolves once deleted.
 */
export function deleteContextDocument(organizationId: string, documentId: string): Promise<void> {
  return apiVoid('DELETE', contextPath(organizationId, documentId));
}

/**
 * `GET /api/organizations/:id/context/:documentId/versions`.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @param signal - Cancels the request.
 * @returns The versions kept, newest first.
 */
export function fetchContextVersions(
  organizationId: string,
  documentId: string,
  signal?: AbortSignal,
): Promise<ContextVersionList> {
  return apiJson(
    'GET',
    contextPath(organizationId, documentId, 'versions'),
    ContextVersionListSchema,
    undefined,
    signal,
  );
}

/**
 * `GET /api/organizations/:id/context/:documentId/versions/:version`.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @param version - Version.
 * @param signal - Cancels the request.
 * @returns The version with its content.
 */
export function fetchContextVersion(
  organizationId: string,
  documentId: string,
  version: number,
  signal?: AbortSignal,
): Promise<ContextVersion> {
  return apiJson(
    'GET',
    contextPath(organizationId, documentId, `versions/${String(version)}`),
    ContextVersionSchema,
    undefined,
    signal,
  );
}

/**
 * `POST /api/organizations/:id/context/:documentId/restore`.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @param version - The version to restore.
 * @param expectedVersion - The current version.
 * @returns The document.
 */
export function restoreContextVersion(
  organizationId: string,
  documentId: string,
  version: number,
  expectedVersion: number,
): Promise<ContextDocument> {
  return apiJson(
    'POST',
    contextPath(organizationId, documentId, 'restore'),
    ContextDocumentSchema,
    {
      version,
      expectedVersion,
    },
  );
}
