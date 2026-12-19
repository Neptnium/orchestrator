import { queryOptions } from '@tanstack/react-query';
import {
  fetchContextDocument,
  fetchContextDocuments,
  fetchContextVersion,
  fetchContextVersions,
} from './api';

/** Root key of every context query, invalidated after each change. */
export const CONTEXT_QUERY_KEY = ['context'] as const;

/**
 * An organization's documents.
 *
 * @param organizationId - Organization.
 * @returns Query options for the list.
 */
export function contextListQuery(organizationId: string) {
  return queryOptions({
    queryKey: [...CONTEXT_QUERY_KEY, organizationId, 'list'] as const,
    queryFn: ({ signal }) => fetchContextDocuments(organizationId, signal),
  });
}

/**
 * One document with its body.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @returns Query options for the document.
 */
export function contextDocumentQuery(organizationId: string, documentId: string) {
  return queryOptions({
    queryKey: [...CONTEXT_QUERY_KEY, organizationId, 'document', documentId] as const,
    queryFn: ({ signal }) => fetchContextDocument(organizationId, documentId, signal),
  });
}

/**
 * A document's history.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @returns Query options for the versions.
 */
export function contextVersionsQuery(organizationId: string, documentId: string) {
  return queryOptions({
    queryKey: [...CONTEXT_QUERY_KEY, organizationId, 'versions', documentId] as const,
    queryFn: ({ signal }) => fetchContextVersions(organizationId, documentId, signal),
  });
}

/**
 * One version with its content.
 *
 * @param organizationId - Organization.
 * @param documentId - Document.
 * @param version - Version.
 * @returns Query options for the version.
 */
export function contextVersionQuery(organizationId: string, documentId: string, version: number) {
  return queryOptions({
    queryKey: [...CONTEXT_QUERY_KEY, organizationId, 'version', documentId, version] as const,
    queryFn: ({ signal }) => fetchContextVersion(organizationId, documentId, version, signal),
  });
}
