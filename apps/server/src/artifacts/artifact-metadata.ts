import { type ArtifactRef } from '@app/protocol';
import { secrets } from '../common/secrets.js';

/**
 * Applies the same schema-aware redaction at upload and at event ingest.
 * @param ref - The private artifact reference.
 * @returns Public artifact metadata with its id and digest intact.
 */
export function redactArtifact(ref: ArtifactRef): ArtifactRef {
  const { artifact } = secrets.redactEventPayload('artifact.created', {
    artifact: ref,
    turnId: null,
    toolCallId: null,
  });
  return { ...artifact, name: artifact.name.replace(/\p{Surrogate}/gu, '\uFFFD') };
}
