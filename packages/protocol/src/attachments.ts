import { z } from 'zod';
import { IdSchema } from './common.js';

/*
 * Files attached to a prompt. The bytes live in the BlobStore; the protocol
 * only carries references.
 */

/** Most attachments one prompt may carry. */
export const MAX_ATTACHMENTS_PER_PROMPT = 10;

/** Largest attachment, in bytes (25 MiB). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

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
});

/** A reference to an uploaded file. */
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/** Schema of a list of attachments on one prompt. */
export const AttachmentListSchema = z.array(AttachmentRefSchema).max(MAX_ATTACHMENTS_PER_PROMPT);
