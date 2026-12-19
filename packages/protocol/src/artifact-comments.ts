import { z } from 'zod';
import { IdSchema, MAX_PROMPT_LENGTH, TimestampSchema } from './common.js';

/** Length limit for a comment or an optional note to the agent. */
export const MAX_ARTIFACT_COMMENT_LENGTH = 2_000;

/** Length limit for text quoted from the preview. */
export const MAX_ARTIFACT_QUOTE_LENGTH = 4_000;

const fraction = z.number().min(0).max(1);

/** Location on one immutable artifact; image coordinates are fractions of the image itself. */
export const ArtifactAnchorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('artifact') }),
  z
    .object({
      kind: z.literal('lines'),
      start: z.number().int().positive(),
      end: z.number().int().positive(),
      quote: z
        .string()
        .max(MAX_ARTIFACT_QUOTE_LENGTH)
        .refine((value) => !value.includes('\0')),
    })
    .refine(({ start, end }) => end >= start, 'The last line must follow the first'),
  z
    .object({
      kind: z.literal('image'),
      x: fraction,
      y: fraction,
      region: z.object({ right: fraction, bottom: fraction }).optional(),
    })
    .refine(
      ({ x, y, region }) => region === undefined || (region.right > x && region.bottom > y),
      'The region must have positive width and height',
    ),
]);

/** Location of a thread on the artifact. */
export type ArtifactAnchor = z.infer<typeof ArtifactAnchorSchema>;

/**
 * Determines which anchored selections a media type supports.
 * @param mediaType - Artifact content type.
 * @returns The supported selection kind beyond a whole-artifact comment.
 */
export function artifactAnchorKind(mediaType: string): ArtifactAnchor['kind'] {
  if (mediaType.startsWith('image/')) return 'image';
  if (
    mediaType.startsWith('text/') ||
    [
      'application/json',
      'application/xml',
      'application/xhtml+xml',
      'application/javascript',
      'application/sql',
    ].includes(mediaType)
  )
    return 'lines';
  return 'artifact';
}

/** Public author identity for a comment or send. */
const authorSchema = z.object({ id: IdSchema.nullable(), name: z.string() });

/** A comment, with a tombstone in place of deleted text. */
export const ArtifactCommentSchema = z.object({
  id: IdSchema,
  author: authorSchema,
  body: z.string().nullable(),
  createdAt: TimestampSchema,
  editedAt: TimestampSchema.nullable(),
  deleted: z.boolean(),
});

/** A version-specific thread and its latest successful send. */
export const ArtifactCommentThreadSchema = z.object({
  id: IdSchema,
  anchor: ArtifactAnchorSchema,
  resolvedAt: TimestampSchema.nullable(),
  sent: z.object({ at: TimestampSchema, by: authorSchema }).nullable(),
  comments: z.array(ArtifactCommentSchema),
});

/** A stored artifact comment thread. */
export type ArtifactCommentThread = z.infer<typeof ArtifactCommentThreadSchema>;

/** One comment displayed in a thread. */
export type ArtifactComment = z.infer<typeof ArtifactCommentSchema>;

/** Comment panel contents and the caller's permissions on the source session. */
export const ArtifactCommentsSchema = z.object({
  threads: z.array(ArtifactCommentThreadSchema),
  newerArtifactId: IdSchema.nullable(),
  canModerate: z.boolean(),
  canSend: z.boolean(),
});

/** Comment panel data for one artifact. */
export type ArtifactComments = z.infer<typeof ArtifactCommentsSchema>;

const body = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ARTIFACT_COMMENT_LENGTH)
  .refine((value) => !value.includes('\0'), 'Comment text cannot contain a NUL character');

/** A new thread and its first comment. */
export const CreateArtifactThreadSchema = z.object({ anchor: ArtifactAnchorSchema, body });

/** Reply, edit, delete, resolve or reopen operations on an existing thread. */
export const UpdateArtifactThreadSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('reply'), body }),
  z.object({ operation: z.literal('edit'), commentId: IdSchema, body }),
  z.object({ operation: z.literal('delete'), commentId: IdSchema }),
  z.object({ operation: z.literal('resolve') }),
  z.object({ operation: z.literal('reopen') }),
]);

/** A change to an existing artifact thread. */
export type UpdateArtifactThread = z.infer<typeof UpdateArtifactThreadSchema>;

/** Error returned when the proposed prompt differs from the current thread. */
export const ARTIFACT_THREAD_CHANGED = 'artifact_thread_changed';

/** The exact message approved by the sender and its optional note. */
export const SendArtifactThreadSchema = z.object({
  preview: z.string().min(1).max(MAX_PROMPT_LENGTH),
  note: z
    .string()
    .trim()
    .max(MAX_ARTIFACT_COMMENT_LENGTH)
    .refine((value) => !value.includes('\0'))
    .default(''),
});

/**
 * Labels a stored anchor in the panel and prompt.
 * @param anchor - Thread location.
 * @returns A short human-readable label.
 */
export function artifactAnchorLabel(anchor: ArtifactAnchor): string {
  switch (anchor.kind) {
    case 'artifact':
      return 'Whole artifact';
    case 'lines':
      return anchor.start === anchor.end
        ? `Line ${anchor.start}`
        : `Lines ${anchor.start}–${anchor.end}`;
    case 'image': {
      const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
      const start = `${percent(anchor.x)} across, ${percent(anchor.y)} down`;
      return anchor.region === undefined
        ? `Image point (${start})`
        : `Image region (${start} to ${percent(anchor.region.right)} across, ${percent(anchor.region.bottom)} down)`;
    }
  }
}

/**
 * Formats the ordinary prompt used by the server and previewed by the sender.
 * @param artifact - Immutable artifact identity.
 * @param thread - Thread snapshot.
 * @param note - Optional instructions from the sender.
 * @returns The prompt text.
 */
export function formatArtifactThreadPrompt(
  artifact: { name: string; id: string; createdAt: string },
  thread: Pick<ArtifactCommentThread, 'anchor' | 'comments'>,
  note = '',
): string {
  const { anchor } = thread;
  const lineBreak = /\r\n|[\n\r\f\v\u0085\u2028\u2029]/g;
  const senderNote = note.trim();
  const quote = (text: string, indent = '') =>
    text
      .split(lineBreak)
      .map((line) => `${indent}> ${line}`)
      .join('\n');

  return [
    `Feedback on artifact "${artifact.name}"`,
    `Version: ${artifact.id} (created ${artifact.createdAt})`,
    `Anchor: ${artifactAnchorLabel(anchor)}`,
    ...(anchor.kind === 'lines' ? [quote(anchor.quote)] : []),
    '',
    'Comments:',
    ...thread.comments.flatMap(({ author, body, deleted }) =>
      deleted || body === null
        ? []
        : [`- ${author.name.replaceAll(lineBreak, ' ')} wrote:`, quote(body, '  ')],
    ),
    ...(senderNote ? ['', 'Note from sender:', quote(senderNote, '  ')] : []),
  ]
    .join('\n')
    .trimEnd();
}
