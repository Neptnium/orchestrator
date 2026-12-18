import { z } from 'zod';
import { MAX_ATTACHMENT_NAME_LENGTH, MediaTypeSchema, Sha256HexSchema } from './attachments.js';
import { IdSchema, TimestampSchema } from './common.js';
import { ProjectScopeSchema } from './projects.js';
import { RUNNER_AUTH_ERROR_CODES, RUNNER_AUTH_HTTP_STATUS } from './runner-tokens.js';

/*
 * Artifacts (the sidebar's "Artifacts"): files a session produced on
 * purpose, kept after the session. The agent saves one through the runner's
 * tool; the runner uploads its bytes over HTTP with its runner token (as an
 * attachment is downloaded), the server stores them in the BlobStore under
 * a key it chooses, and the runner records it in the timeline with an
 * `artifact.created` event. See docs/protocol.md, "Artifacts".
 */

/** Largest artifact, in bytes (100 MiB). */
export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;

/** Most artifacts one session may save. */
export const MAX_ARTIFACTS_PER_SESSION = 100;

/** Longest artifact name, in characters (as for an attachment). */
export const MAX_ARTIFACT_NAME_LENGTH = MAX_ATTACHMENT_NAME_LENGTH;

/** Most artifacts one page of a list holds. */
export const MAX_ARTIFACT_PAGE_SIZE = 100;

/** Artifacts a page holds when the request names no size. */
export const ARTIFACT_PAGE_SIZE = 50;

/**
 * Schema of an artifact name: a file name for display and download, never a
 * path the server or the browser trusts.
 */
export const ArtifactNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ARTIFACT_NAME_LENGTH)
  .refine((value) => !/[/\\\0]/.test(value), 'File name must not contain a path');

/**
 * Schema of a reference to an artifact, as the upload answers it and the
 * `artifact.created` event carries it.
 *
 * @remarks
 * Like `AttachmentRefSchema`, with a digest that is always there.
 */
export const ArtifactRefSchema = z.object({
  /** Artifact id, assigned by the server at upload. */
  id: IdSchema,
  name: ArtifactNameSchema,
  /** Media type of the bytes, as the runner named it. */
  mediaType: MediaTypeSchema,
  /** Size in bytes. */
  size: z.int().min(0).max(MAX_ARTIFACT_BYTES),
  /** SHA-256 of the bytes, checked by the server at upload. */
  sha256: Sha256HexSchema,
});

/** A reference to an artifact. */
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

/** Schema of an artifact as the API returns it. */
export const ArtifactSchema = z.object({
  id: IdSchema,
  /** File name, for display and the download's file name. */
  name: z.string(),
  mediaType: z.string(),
  /** Size in bytes. */
  size: z.int().min(0),
  /** SHA-256 of the bytes, lowercase hexadecimal. */
  sha256: z.string(),
  /** The session that saved it. */
  sessionId: IdSchema,
  /** The session's project, or null for a session without project. */
  projectId: IdSchema.nullable(),
  createdAt: TimestampSchema,
});

/** An artifact as the API returns it. */
export type Artifact = z.infer<typeof ArtifactSchema>;

/**
 * Schema of the query of `GET /api/artifacts`.
 *
 * @remarks
 * `projectId`: a project's artifacts, or `none` for those of sessions
 * without project; `sessionId`: one session's. Both absent: every artifact
 * of the user (with organizations: of the projects of the organization
 * `organizationId` names, or of the current one, plus the caller's own
 * project-less sessions, see `OrganizationFilterQuerySchema`). With
 * organizations, a `sessionId` decides the organization (the
 * `artifact_filter` resolver), and a `projectId` or `organizationId` sent
 * with it must agree, else 400. Newest first; `before` is the id of the
 * last artifact of the previous page.
 */
export const ArtifactListQuerySchema = z.object({
  projectId: ProjectScopeSchema.optional(),
  organizationId: IdSchema.optional(),
  sessionId: IdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_ARTIFACT_PAGE_SIZE).default(ARTIFACT_PAGE_SIZE),
  before: IdSchema.optional(),
});

/** Query of `GET /api/artifacts`. */
export type ArtifactListQuery = z.input<typeof ArtifactListQuerySchema>;

/** Schema of `GET /api/artifacts`: a page of artifacts, newest first. */
export const ArtifactPageSchema = z.object({
  artifacts: z.array(ArtifactSchema).max(MAX_ARTIFACT_PAGE_SIZE),
  /** True when older artifacts exist after this page. */
  hasMore: z.boolean(),
});

/** A page of artifacts. */
export type ArtifactPage = z.infer<typeof ArtifactPageSchema>;

/** A catalog cursor preserves the database timestamp precision and breaks ties by id. */
const catalogCursorSchema = z
  .string()
  .max(80)
  .refine((value) => {
    const [timestamp, id, extra] = value.split(',');
    return (
      extra === undefined &&
      timestamp !== undefined &&
      !timestamp.startsWith('0000-') &&
      TimestampSchema.safeParse(timestamp).success &&
      IdSchema.safeParse(id).success
    );
  }, 'Invalid artifact catalog cursor');

/** Filters for the catalog in the current organization and readable personal sessions. */
export const ArtifactCatalogQuerySchema = ArtifactListQuerySchema.pick({
  projectId: true,
  sessionId: true,
  limit: true,
}).extend({
  before: catalogCursorSchema.optional(),
  /** Literal case-insensitive substring of the artifact's filename. */
  name: z.string().trim().min(1).max(MAX_ARTIFACT_NAME_LENGTH).optional(),
  /** An exact media type or a family such as image/*. */
  mediaType: z
    .union([
      MediaTypeSchema,
      z
        .string()
        .max(255)
        .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/\*$/),
    ])
    .optional(),
});

/** A readable artifact and its producing session and project labels. */
export const CatalogArtifactSchema = ArtifactSchema.extend({
  sessionName: z.string(),
  projectName: z.string().nullable(),
});

/** An artifact and the source labels shown in the catalog. */
export type CatalogArtifact = z.infer<typeof CatalogArtifactSchema>;

/** A newest-first catalog page with a continuation only when more visible rows exist. */
export const ArtifactCatalogPageSchema = z.object({
  artifacts: CatalogArtifactSchema.array().max(MAX_ARTIFACT_PAGE_SIZE),
  nextCursor: catalogCursorSchema.nullable(),
});

/** A page of the artifact catalog. */
export type ArtifactCatalogPage = z.infer<typeof ArtifactCatalogPageSchema>;

/**
 * Builds the `Content-Disposition` of an artifact download.
 *
 * @remarks
 * Always `attachment`: an artifact is never shown inline from the app's
 * origin, so an HTML or SVG file cannot run there. `filename` is an ASCII
 * fallback (other characters, quotes and `\` become `_`); `filename*`
 * carries the name in UTF-8 (RFC 6266, RFC 8187).
 *
 * @param name - The artifact's name.
 * @returns The header's value.
 */
export function artifactContentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Schema of the query of the runner's upload route
 * ({@link runnerArtifactUploadPath}): what the bytes in the body are.
 */
export const ArtifactUploadQuerySchema = z.object({
  /**
   * Correlation id chosen by the runner, one per saved file. A retry with
   * the same id from the same session gets the artifact already stored
   * (200) instead of a second one.
   */
  requestId: IdSchema,
  name: ArtifactNameSchema,
  mediaType: MediaTypeSchema,
  /** SHA-256 of the body, which the server checks while storing it. */
  sha256: Sha256HexSchema,
});

/** What an artifact upload carries besides its bytes. */
export type ArtifactUploadQuery = z.infer<typeof ArtifactUploadQuerySchema>;

/**
 * Path of the artifact upload route of runners, with its query, relative to
 * the server's URL (`ORCH_SERVER_URL`).
 *
 * @remarks
 * `POST` with `Authorization: Bearer <runner token>`, the bytes as the body
 * (`Content-Type: application/octet-stream`) and a `Content-Length`. The
 * server answers 201 with the {@link ArtifactSchema} (200 for a repeated
 * `requestId`), or an `ArtifactUploadError` body.
 *
 * @param sessionId - Session that saves the file.
 * @param query - What the bytes are.
 * @returns The path, for example `/api/runner/sessions/<id>/artifacts?requestId=…`.
 * @throws ZodError when an id, the name, the media type or the digest is invalid.
 */
export function runnerArtifactUploadPath(sessionId: string, query: ArtifactUploadQuery): string {
  const { requestId, name, mediaType, sha256 } = ArtifactUploadQuerySchema.parse(query);
  const search = new URLSearchParams({ requestId, name, mediaType, sha256 });
  return `/api/runner/sessions/${IdSchema.parse(sessionId)}/artifacts?${search.toString()}`;
}

/**
 * How long a runner waits for one artifact upload, in milliseconds
 * (10 minutes: 100 MiB at about 170 KiB/s).
 */
export const ARTIFACT_UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** Most artifact uploads one runner runs at the same time. */
export const MAX_CONCURRENT_ARTIFACT_UPLOADS = 2;

/** Uploads a runner tries for one file before the agent's tool fails. */
export const MAX_ARTIFACT_UPLOAD_ATTEMPTS = 3;

/**
 * Error codes of the artifact upload route.
 *
 * @remarks
 * - `unauthorized`, `token_superseded`, `insufficient_scope`: the runner
 *   token is refused (see {@link RUNNER_AUTH_ERROR_CODES}); the route needs
 *   the `events` scope;
 * - `not_found`: no such session, or not attached to the token's sandbox
 *   (one code for both);
 * - `session_closed`: the session ended;
 * - `too_large`: the body is larger than {@link MAX_ARTIFACT_BYTES};
 * - `size_mismatch`: the body's length is not its `Content-Length`;
 * - `digest_mismatch`: the body's SHA-256 is not the query's `sha256`;
 * - `limit_reached`: the session has {@link MAX_ARTIFACTS_PER_SESSION}
 *   artifacts;
 * - `internal`: the bytes could not be stored.
 *
 * `size_mismatch`, `digest_mismatch` and `internal` may succeed when the
 * file is sent again ({@link isRetryableArtifactUploadError}); the others
 * are final.
 */
export const ARTIFACT_UPLOAD_ERROR_CODES = [
  ...RUNNER_AUTH_ERROR_CODES,
  'not_found',
  'session_closed',
  'too_large',
  'size_mismatch',
  'digest_mismatch',
  'limit_reached',
  'internal',
] as const;

/** Schema of an artifact upload error code. */
export const ArtifactUploadErrorCodeSchema = z.enum(ARTIFACT_UPLOAD_ERROR_CODES);

/** An artifact upload error code, see {@link ARTIFACT_UPLOAD_ERROR_CODES}. */
export type ArtifactUploadErrorCode = z.infer<typeof ArtifactUploadErrorCodeSchema>;

/** HTTP status of each artifact upload error code. */
export const ARTIFACT_UPLOAD_HTTP_STATUS: Readonly<Record<ArtifactUploadErrorCode, number>> = {
  ...RUNNER_AUTH_HTTP_STATUS,
  not_found: 404,
  session_closed: 410,
  too_large: 413,
  size_mismatch: 400,
  digest_mismatch: 422,
  limit_reached: 409,
  internal: 500,
};

/**
 * Tells whether uploading the same file again can succeed after an error.
 *
 * @param code - Error code.
 * @returns True for `size_mismatch` and `digest_mismatch` (the bytes were
 *   damaged on the way) and `internal`.
 */
export function isRetryableArtifactUploadError(code: ArtifactUploadErrorCode): boolean {
  return code === 'size_mismatch' || code === 'digest_mismatch' || code === 'internal';
}

/**
 * Builds the BlobStore key of an artifact's bytes. Only the server creates
 * it, from ids it assigned: no request names a key.
 *
 * @param sessionId - The artifact's session.
 * @param artifactId - The artifact.
 * @returns `sessions/<session>/artifacts/<artifact>`.
 * @throws ZodError when an id is not a UUID.
 */
export function artifactBlobKey(sessionId: string, artifactId: string): string {
  return `sessions/${IdSchema.parse(sessionId)}/artifacts/${IdSchema.parse(artifactId)}`;
}
