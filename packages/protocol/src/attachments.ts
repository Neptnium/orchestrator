import { z } from 'zod';
import { IdSchema } from './common.js';
import { RUNNER_AUTH_ERROR_CODES, RUNNER_AUTH_HTTP_STATUS } from './runner-tokens.js';

/*
 * Files attached to a prompt. The bytes live in the BlobStore; the protocol
 * only carries references. A runner fetches the bytes of an attachment
 * referenced by a prompt command over HTTP, authenticated with its runner
 * token (see {@link runnerAttachmentPath}).
 */

/** Most attachments one prompt may carry. */
export const MAX_ATTACHMENTS_PER_PROMPT = 10;

/** Largest attachment, in bytes (25 MiB). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Most attachment bytes one prompt may carry (10 files of 25 MiB). */
export const MAX_PROMPT_ATTACHMENT_BYTES = MAX_ATTACHMENTS_PER_PROMPT * MAX_ATTACHMENT_BYTES;

/** Maximum length of an attachment file name, in characters. */
export const MAX_ATTACHMENT_NAME_LENGTH = 255;

/**
 * Schema of a media type without parameters, for example `image/png`.
 *
 * @remarks
 * Lowercase `type/subtype` with the token characters of RFC 6838. Parameters
 * (`; charset=utf-8`) are not kept: the server normalizes before storing.
 */
export const MediaTypeSchema = z
  .string()
  .max(255)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/, 'Invalid media type');

/** Schema of a SHA-256 digest in lowercase hexadecimal (64 characters). */
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Invalid SHA-256 digest');

/**
 * Schema of a reference to an uploaded file.
 *
 * @remarks
 * Returned by the upload route and carried, unchanged, by the prompt command
 * and the `user.message` event. `name` is the client's file name: display
 * only, never a path the server or runner trusts.
 */
export const AttachmentRefSchema = z.object({
  /** Attachment id, assigned by the server at upload. */
  id: IdSchema,
  /** Original file name, for display. */
  name: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ATTACHMENT_NAME_LENGTH)
    .refine((value) => !/[/\\\0]/.test(value), 'File name must not contain a path'),
  /** Media type of the bytes, as normalized by the server. */
  mediaType: MediaTypeSchema,
  /** Size in bytes. */
  size: z.int().min(0).max(MAX_ATTACHMENT_BYTES),
  /**
   * SHA-256 of the bytes, computed by the server at upload. Optional only so
   * that references written before it existed keep parsing: a server that
   * stores attachments always sets it, and a runner refuses to use bytes it
   * cannot check against it.
   */
  sha256: Sha256HexSchema.optional(),
});

/** A reference to an uploaded file. */
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/** Schema of a list of attachments on one prompt. */
export const AttachmentListSchema = z.array(AttachmentRefSchema).max(MAX_ATTACHMENTS_PER_PROMPT);

/**
 * Path of the attachment download route of runners, relative to the
 * server's URL (`ORCH_SERVER_URL`).
 *
 * @remarks
 * `GET` with `Authorization: Bearer <runner token>`. The server answers the
 * bytes (`200`, `Content-Type: application/octet-stream`, `Content-Length`)
 * only when the session is attached to the token's sandbox and one of the
 * session's `session.prompt` commands references the attachment; errors are
 * {@link AttachmentDownloadErrorSchema} bodies. The token never goes in the
 * URL.
 *
 * @param sessionId - Session whose prompt command references the attachment.
 * @param attachmentId - Attachment id, as in the reference.
 * @returns The path, for example `/api/runner/sessions/<id>/attachments/<id>`.
 * @throws ZodError when an id is not a UUID.
 */
export function runnerAttachmentPath(sessionId: string, attachmentId: string): string {
  return `/api/runner/sessions/${IdSchema.parse(sessionId)}/attachments/${IdSchema.parse(attachmentId)}`;
}

/**
 * How long a runner waits for one attachment download, in milliseconds
 * (5 minutes: 25 MiB at about 85 KiB/s). It then retries, see the docs.
 */
export const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** Most attachment downloads one runner runs at the same time. */
export const MAX_CONCURRENT_ATTACHMENT_DOWNLOADS = 3;

/** Downloads a runner tries for one attachment before giving up on it. */
export const MAX_ATTACHMENT_DOWNLOAD_ATTEMPTS = 3;

/**
 * Most bytes of verified attachment files a runner keeps for one session
 * (500 MiB: the files of a full prompt, and as much again of earlier ones).
 *
 * @remarks
 * A runner reuses the file it already verified for an attachment named again
 * in the same session. Before downloading a prompt's files, it deletes the
 * least recently used files the prompt does not name until the session's
 * files, the new ones included, fit in this bound.
 */
export const MAX_STAGED_ATTACHMENT_BYTES = 2 * MAX_PROMPT_ATTACHMENT_BYTES;

/**
 * Error codes of the attachment download route.
 *
 * @remarks
 * `unauthorized`, `token_superseded`, `insufficient_scope`: the runner token
 * is refused (see {@link RUNNER_AUTH_ERROR_CODES}); the route needs the
 * `events` scope. `not_found`: no such
 * session or attachment, the session is not attached to the token's
 * sandbox, or none of its `session.prompt` or `session.edit_prompt` commands
 * references the attachment (one code for all, so a runner learns nothing about other
 * sandboxes). `session_closed`: the session ended (stopped, crashed or
 * failed). `internal`: the bytes cannot be read.
 */
export const ATTACHMENT_DOWNLOAD_ERROR_CODES = [
  ...RUNNER_AUTH_ERROR_CODES,
  'not_found',
  'session_closed',
  'internal',
] as const;

/** Schema of an attachment download error code. */
export const AttachmentDownloadErrorCodeSchema = z.enum(ATTACHMENT_DOWNLOAD_ERROR_CODES);

/** An attachment download error code, see {@link ATTACHMENT_DOWNLOAD_ERROR_CODES}. */
export type AttachmentDownloadErrorCode = z.infer<typeof AttachmentDownloadErrorCodeSchema>;

/** HTTP status of each attachment download error code. */
export const ATTACHMENT_DOWNLOAD_HTTP_STATUS: Readonly<
  Record<AttachmentDownloadErrorCode, number>
> = {
  ...RUNNER_AUTH_HTTP_STATUS,
  not_found: 404,
  session_closed: 410,
  internal: 500,
};

/**
 * Path of the route that deletes an attachment, `DELETE /api/attachments/:id`.
 *
 * @remarks
 * The owner deletes an attachment no prompt has named, for example a file
 * removed from the message being written: the row goes at once and its bytes
 * shortly after. The answer is `204`; errors are
 * {@link AttachmentDeleteErrorSchema} bodies.
 *
 * @param attachmentId - Attachment id, as in the reference.
 * @returns The path, for example `/api/attachments/<id>`.
 * @throws ZodError when the id is not a UUID.
 */
export function attachmentPath(attachmentId: string): string {
  return `/api/attachments/${IdSchema.parse(attachmentId)}`;
}

/**
 * Error codes of the attachment delete route ({@link attachmentPath}).
 *
 * @remarks
 * `not_found`: the caller has no attachment with this id (never uploaded,
 * already deleted or expired, or another user's: one code for all, so a
 * user learns nothing about other users' files). `in_use`: a prompt named
 * the attachment, so it stays with the session history (and a queued prompt
 * may still need its bytes); the retention rules of the server delete it.
 */
export const ATTACHMENT_DELETE_ERROR_CODES = ['not_found', 'in_use'] as const;

/** Schema of an attachment delete error code. */
export const AttachmentDeleteErrorCodeSchema = z.enum(ATTACHMENT_DELETE_ERROR_CODES);

/** An attachment delete error code, see {@link ATTACHMENT_DELETE_ERROR_CODES}. */
export type AttachmentDeleteErrorCode = z.infer<typeof AttachmentDeleteErrorCodeSchema>;

/** HTTP status of each attachment delete error code. */
export const ATTACHMENT_DELETE_HTTP_STATUS: Readonly<Record<AttachmentDeleteErrorCode, number>> = {
  not_found: 404,
  in_use: 409,
};

/**
 * Tells whether a runner may use downloaded bytes for a reference.
 *
 * @remarks
 * The size must be the reference's, and the digest must be present and
 * equal: bytes that cannot be checked are not used.
 *
 * @param ref - The reference from the prompt command.
 * @param download - Size and SHA-256 (lowercase hex) of the bytes received.
 * @returns `ok`, or why the bytes are refused.
 */
export function checkAttachmentDownload(
  ref: Pick<AttachmentRef, 'size' | 'sha256'>,
  download: { size: number; sha256: string },
): 'ok' | 'size_mismatch' | 'no_digest' | 'digest_mismatch' {
  if (download.size !== ref.size) return 'size_mismatch';
  if (ref.sha256 === undefined) return 'no_digest';
  return download.sha256 === ref.sha256 ? 'ok' : 'digest_mismatch';
}
