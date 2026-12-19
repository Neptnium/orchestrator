import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_UPLOAD_HTTP_STATUS,
  artifactBlobKey,
  artifactContentDisposition,
  ArtifactCatalogPageSchema,
  ArtifactCatalogQuerySchema,
  ArtifactListQuerySchema,
  ArtifactPageSchema,
  ArtifactRefSchema,
  ArtifactSchema,
  ArtifactUploadErrorSchema,
  ArtifactUploadQuerySchema,
  isRetryableArtifactUploadError,
  MAX_ARTIFACT_BYTES,
  parseEventPayload,
  REDACTED,
  RUNNER_CAPABILITIES,
  runnerArtifactUploadPath,
  SecretRedactor,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const SESSION = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e71';
const SHA = 'a'.repeat(64);
const TS = '2026-12-12T09:00:00.000Z';

const ref = {
  id: ID,
  name: 'speed-trap-solve.pdf',
  mediaType: 'application/pdf',
  size: 48_213,
  sha256: SHA,
};

describe('artifact references', () => {
  it('parse with every field, the digest required', () => {
    expect(ArtifactRefSchema.parse(ref)).toEqual(ref);
    const { sha256: _sha256, ...withoutDigest } = ref;
    expect(ArtifactRefSchema.safeParse(withoutDigest).success).toBe(false);
  });

  it('refuse a path, a bad media type and an oversized file', () => {
    expect(ArtifactRefSchema.safeParse({ ...ref, name: '../etc/passwd' }).success).toBe(false);
    expect(ArtifactRefSchema.safeParse({ ...ref, name: 'a\\b' }).success).toBe(false);
    expect(ArtifactRefSchema.safeParse({ ...ref, mediaType: 'PDF' }).success).toBe(false);
    expect(ArtifactRefSchema.safeParse({ ...ref, size: MAX_ARTIFACT_BYTES + 1 }).success).toBe(
      false,
    );
    expect(ArtifactRefSchema.safeParse({ ...ref, sha256: 'A'.repeat(64) }).success).toBe(false);
  });

  it('go into artifact.created, which stays valid once redacted', () => {
    const payload = parseEventPayload('artifact.created', {
      artifact: { ...ref, name: 'gzctf-token-0123456789.txt', mediaType: 'text/plain' },
      turnId: 't-1',
      toolCallId: 'call-1',
    });
    const redactor = new SecretRedactor();
    redactor.add('gzctf-token-0123456789');
    redactor.add(SHA);
    redactor.add(ID);
    const redacted = redactor.redactEventPayload('artifact.created', payload);
    expect(redacted.artifact).toEqual({
      ...ref,
      name: `${REDACTED}.txt`,
      mediaType: 'text/plain',
    });
    expect(parseEventPayload('artifact.created', redacted)).toEqual(redacted);
  });
});

describe('artifact catalog', () => {
  const before = `2026-12-12T09:00:00.001237Z,${ID}`;

  it('parses combined filters and preserves precise cursors', () => {
    const query = {
      projectId: 'none',
      sessionId: SESSION,
      mediaType: 'image/*',
      name: ' report ',
      before,
    };
    expect(ArtifactCatalogQuerySchema.parse(query)).toEqual({
      ...query,
      name: 'report',
      limit: 50,
    });
    const entry = {
      ...ref,
      sessionId: SESSION,
      projectId: null,
      createdAt: TS,
      projectName: null,
      sessionName: 'Working notes',
    };
    expect(ArtifactCatalogPageSchema.parse({ artifacts: [entry], nextCursor: before })).toEqual({
      artifacts: [entry],
      nextCursor: before,
    });
  });

  it.each([
    { before: ID },
    { before: `invalid,${ID}` },
    { before: `0000-12-12T09:00:00.001237Z,${ID}` },
    { limit: '101' },
    { name: ' ' },
    { mediaType: '*/png' },
  ])('rejects invalid filters %j', (query) => {
    expect(ArtifactCatalogQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe('artifact lists', () => {
  it('filter by project scope and session, with a default page size', () => {
    expect(ArtifactListQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(ArtifactListQuerySchema.parse({ projectId: 'none', limit: '10', before: ID })).toEqual({
      projectId: 'none',
      limit: 10,
      before: ID,
    });
    expect(ArtifactListQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(ArtifactListQuerySchema.safeParse({ sessionId: 'x' }).success).toBe(false);
  });

  it('return pages of artifacts', () => {
    const artifact = { ...ref, sessionId: SESSION, projectId: null, createdAt: TS };
    expect(ArtifactSchema.parse(artifact)).toEqual(artifact);
    expect(ArtifactPageSchema.parse({ artifacts: [artifact], hasMore: false })).toEqual({
      artifacts: [artifact],
      hasMore: false,
    });
  });
});

describe('artifact downloads', () => {
  it('are always attachments, with an ASCII fallback and the UTF-8 name', () => {
    expect(artifactContentDisposition('report.pdf')).toBe(
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );
    expect(artifactContentDisposition('boule de Noël "v2".png')).toBe(
      `attachment; filename="boule de No_l _v2_.png"; filename*=UTF-8''boule%20de%20No%C3%ABl%20%22v2%22.png`,
    );
    expect(artifactContentDisposition("it's (1).txt")).toBe(
      `attachment; filename="it's (1).txt"; filename*=UTF-8''it%27s%20%281%29.txt`,
    );
  });

  it('read bytes from a key the server builds', () => {
    expect(artifactBlobKey(SESSION, ID)).toBe(`sessions/${SESSION}/artifacts/${ID}`);
    expect(() => artifactBlobKey('../x', ID)).toThrow();
  });
});

describe('the runner upload route', () => {
  it('carries what the bytes are in its query', () => {
    const query = { requestId: ID, name: 'boule de Noël.png', mediaType: 'image/png', sha256: SHA };
    const path = runnerArtifactUploadPath(SESSION, query);
    expect(path.startsWith(`/api/runner/sessions/${SESSION}/artifacts?`)).toBe(true);
    const search = Object.fromEntries(new URL(path, 'http://server').searchParams);
    expect(ArtifactUploadQuerySchema.parse(search)).toEqual(query);
    expect(() => runnerArtifactUploadPath(SESSION, { ...query, name: 'a/b' })).toThrow();
  });

  it('has its error codes, statuses and retry rule', () => {
    const body = {
      statusCode: 413,
      error: 'Payload Too Large',
      message: 'Too large',
      code: 'too_large',
    };
    expect(ArtifactUploadErrorSchema.parse(body)).toEqual(body);
    expect(ARTIFACT_UPLOAD_HTTP_STATUS.too_large).toBe(413);
    expect(isRetryableArtifactUploadError('digest_mismatch')).toBe(true);
    expect(isRetryableArtifactUploadError('limit_reached')).toBe(false);
    expect(RUNNER_CAPABILITIES).toContain('artifacts');
  });
});
