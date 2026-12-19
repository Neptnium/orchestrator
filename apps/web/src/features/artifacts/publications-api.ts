import {
  ARTIFACT_PUBLICATION_SIGN_IN_REQUIRED,
  ArtifactPublicationListSchema,
  ArtifactPublicationSchema,
  ArtifactPublicationSecretSchema,
  artifactPublicationsPath,
  PUBLISHED_ARTIFACT_CONTENT_PATH,
  PUBLISHED_ARTIFACT_PATH,
  PUBLISHED_ARTIFACT_VIEW_PATH,
  PublishedArtifactSchema,
  type ArtifactPublicationAudience,
} from '@app/protocol';
import { apiJson, ApiRequestError, apiVoid } from '../../lib/http';

/** Publication audience and expiry set by the editor. */
export interface PublicationSettings {
  audience: ArtifactPublicationAudience;
  expiresAt: string | null;
}

/**
 * Loads the publication management state for a session.
 * @param sessionId - Producing session id.
 * @param signal - Cancels the request.
 * @returns Parsed publication list.
 */
export function fetchPublications(sessionId: string, signal?: AbortSignal) {
  return apiJson(
    'GET',
    artifactPublicationsPath(sessionId),
    ArtifactPublicationListSchema,
    undefined,
    signal,
  );
}

/**
 * Publishes an artifact and returns its one-time bearer.
 * @param sessionId - Producing session id.
 * @param artifactId - Artifact version id.
 * @param settings - Audience and optional expiry.
 * @returns New publication and credential.
 */
export function createPublication(
  sessionId: string,
  artifactId: string,
  settings: PublicationSettings,
) {
  return apiJson('POST', artifactPublicationsPath(sessionId), ArtifactPublicationSecretSchema, {
    artifactId,
    ...settings,
  });
}

/**
 * Changes link settings or advances its immutable snapshot reference.
 * @param sessionId - Producing session id.
 * @param id - Publication id.
 * @param changes - Settings or replacement artifact id.
 * @returns Updated management metadata.
 */
export function updatePublication(
  sessionId: string,
  id: string,
  changes: Partial<PublicationSettings> & { artifactId?: string },
) {
  return apiJson(
    'PATCH',
    artifactPublicationsPath(sessionId, id),
    ArtifactPublicationSchema,
    changes,
  );
}

/**
 * Rotates a bearer and returns the replacement once.
 * @param sessionId - Producing session id.
 * @param id - Publication id.
 * @returns Metadata and replacement credential.
 */
export function rotatePublication(sessionId: string, id: string) {
  return apiJson(
    'POST',
    `${artifactPublicationsPath(sessionId, id)}/rotate`,
    ArtifactPublicationSecretSchema,
  );
}

/**
 * Revokes a link.
 * @param sessionId - Producing session id.
 * @param id - Publication id.
 * @returns A promise that resolves on revocation.
 */
export function revokePublication(sessionId: string, id: string) {
  return apiVoid('DELETE', artifactPublicationsPath(sessionId, id));
}

/** Admission needs a signed-in viewer. The public route owns the redirect. */
export class PublicationSignInRequired extends Error {}

async function readPublished(path: string, token: string, signal?: AbortSignal) {
  const response = await fetch(path, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    credentials: 'same-origin',
    signal,
  });
  if (response.ok) return response;
  const body: unknown = await response.json().catch(() => null);
  if (
    response.status === 401 &&
    typeof body === 'object' &&
    body !== null &&
    'code' in body &&
    body.code === ARTIFACT_PUBLICATION_SIGN_IN_REQUIRED
  ) {
    throw new PublicationSignInRequired();
  }
  throw new ApiRequestError('Couldn’t open this artifact.', response.status);
}

/**
 * Reads public metadata with a bearer that stays out of the request URL.
 * @param token - Publication bearer.
 * @param signal - Cancels the request.
 * @returns Published snapshot metadata.
 */
export async function fetchPublishedArtifact(token: string, signal?: AbortSignal) {
  const response = await readPublished(PUBLISHED_ARTIFACT_PATH, token, signal);
  return PublishedArtifactSchema.parse(await response.json());
}

/**
 * Reads the published bytes for an isolated viewer or a download.
 * @param token - Publication bearer.
 * @param signal - Cancels the request.
 * @returns Artifact bytes.
 */
export async function fetchPublishedContent(token: string, signal?: AbortSignal): Promise<Blob> {
  const response = await readPublished(PUBLISHED_ARTIFACT_CONTENT_PATH, token, signal);
  return response.blob();
}

/**
 * Makes a viewer URL without sending the token in a navigational request.
 * @param token - The newly issued bearer.
 * @returns A shareable URL on the current origin.
 */
export function publicationUrl(token: string): string {
  const url = new URL(PUBLISHED_ARTIFACT_VIEW_PATH, window.location.origin);
  url.hash = token;
  return url.href;
}

/** Full-document navigation applies the public viewer's response policy after sign-in. */
export const publicationNavigation = {
  /**
   * Restores the fragment and reloads the viewer document.
   * @param token - Publication bearer kept in this tab during sign-in.
   */
  reload(token: string): void {
    window.history.replaceState(window.history.state, '', publicationUrl(token));
    window.location.reload();
  },
};
