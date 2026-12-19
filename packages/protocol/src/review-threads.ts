import { z } from 'zod';
import { IdSchema, MAX_PROMPT_LENGTH, TimestampSchema } from './common.js';
import {
  WorkspaceEntryPathSchema,
  WorkspaceReviewRepositoryIdSchema,
  WorkspaceReviewRepositoriesSchema,
  WorkspaceReviewScopeSchema,
  WorkspaceViewedMarkSchema,
} from './workspace.js';

/** Maximum characters in a review comment or sender note. */
export const MAX_REVIEW_THREAD_COMMENT_LENGTH = 2_000;

/** Maximum characters in a saved diff selection. */
export const MAX_REVIEW_QUOTE_LENGTH = 8_000;

/** Maximum number of source lines in a saved diff selection. */
export const MAX_REVIEW_ANCHOR_LINES = 80;

const commentBody = z
  .string()
  .trim()
  .min(1)
  .max(MAX_REVIEW_THREAD_COMMENT_LENGTH)
  .refine((value) => !value.includes('\0'));

const side = z.enum(['old', 'new']);

/** Version and source lines where a thread was created. */
export const ReviewAnchorSchema = z
  .object({
    repository: WorkspaceReviewRepositoryIdSchema,
    path: WorkspaceEntryPathSchema,
    comparison: WorkspaceReviewScopeSchema,
    identity: WorkspaceViewedMarkSchema.shape.identity,
    side,
    start: z.int().positive(),
    end: z.int().positive(),
    quote: z
      .string()
      .max(MAX_REVIEW_QUOTE_LENGTH)
      .refine((value) => !value.includes('\0')),
  })
  .refine(
    ({ start, end, quote }) =>
      end >= start &&
      end - start < MAX_REVIEW_ANCHOR_LINES &&
      quote.split('\n').length === end - start + 1,
    'The quote must cover the selected lines',
  );

/** A review thread's original anchor, including the selected side and patch identity. */
export type ReviewAnchor = z.infer<typeof ReviewAnchorSchema>;

const author = z.object({ id: IdSchema.nullable(), name: z.string() });

/** A comment or a tombstone for a deleted comment. */
export const ReviewThreadCommentSchema = z.object({
  id: IdSchema,
  author,
  body: z.string().nullable(),
  createdAt: TimestampSchema,
  editedAt: TimestampSchema.nullable(),
  deleted: z.boolean(),
});

/** A comment attached to a workspace review thread. */
export type ReviewThreadComment = z.infer<typeof ReviewThreadCommentSchema>;

/** A persisted workspace discussion with its creation anchor and delivery status. */
export const ReviewThreadSchema = z.object({
  id: IdSchema,
  anchor: ReviewAnchorSchema,
  createdAt: TimestampSchema,
  resolvedAt: TimestampSchema.nullable(),
  sentAt: TimestampSchema.nullable(),
  sentBy: author.nullable(),
  comments: z.array(ReviewThreadCommentSchema),
});

/** A stored workspace review discussion. */
export type ReviewThread = z.infer<typeof ReviewThreadSchema>;

/** Session discussions and the caller's permissions. */
export const ReviewThreadsSchema = z.object({
  threads: z.array(ReviewThreadSchema),
  repositories: WorkspaceReviewRepositoriesSchema,
  canModerate: z.boolean(),
  canSend: z.boolean(),
});

/** A session's workspace discussions as seen by one caller. */
export type ReviewThreads = z.infer<typeof ReviewThreadsSchema>;

/** Body for creating a thread and its first comment. */
export const CreateReviewThreadSchema = z.object({ anchor: ReviewAnchorSchema, body: commentBody });

/** Body for replying, editing, deleting, resolving or reopening. */
export const UpdateReviewThreadSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('reply'), body: commentBody }),
  z.object({ operation: z.literal('edit'), commentId: IdSchema, body: commentBody }),
  z.object({ operation: z.literal('delete'), commentId: IdSchema }),
  z.object({ operation: z.literal('resolve') }),
  z.object({ operation: z.literal('reopen') }),
]);

/** An update to a workspace review thread. */
export type UpdateReviewThread = z.infer<typeof UpdateReviewThreadSchema>;

/** Stable error code when the approved text no longer matches the thread. */
export const REVIEW_THREAD_CHANGED = 'review_thread_changed';

/** Body for sending a thread through the session's ordinary prompt queue. */
export const SendReviewThreadSchema = z.object({
  preview: z.string().min(1).max(MAX_PROMPT_LENGTH),
  note: z
    .string()
    .trim()
    .max(MAX_REVIEW_THREAD_COMMENT_LENGTH)
    .refine((value) => !value.includes('\0'))
    .default(''),
});

/** Body for sending a fresh selection and creating a thread in its history. */
export const SendReviewSelectionSchema = SendReviewThreadSchema.extend({
  anchor: ReviewAnchorSchema,
});

const lineBreak = /\r\n|[\n\r\f\v\u0085\u2028\u2029]/g;

/**
 * Labels a line selection for a thread header or prompt.
 * @param anchor - Selection side and range.
 * @returns A short description of the selected lines.
 */
export function reviewAnchorLabel(anchor: Pick<ReviewAnchor, 'side' | 'start' | 'end'>): string {
  const range =
    anchor.start === anchor.end ? `line ${anchor.start}` : `lines ${anchor.start}–${anchor.end}`;
  return `${anchor.side === 'old' ? 'Old' : 'New'} ${range}`;
}

/**
 * Builds the exact ordinary prompt used by the preview and server.
 * @param thread - Original anchor and comments in display order.
 * @param note - Optional message from the sender.
 * @param repositoryName - Stable label derived from the session checkout selection.
 * @returns The message to queue.
 */
export function formatReviewThreadPrompt(
  thread: Pick<ReviewThread, 'anchor' | 'comments'>,
  note = '',
  repositoryName = thread.anchor.repository,
): string {
  const { anchor } = thread;
  const quote = (text: string) =>
    text
      .split(lineBreak)
      .map((line) => `  > ${line}`)
      .join('\n');
  const senderNote = note.trim();
  const comments = thread.comments.flatMap(({ author: writer, body, deleted }) =>
    deleted || body === null
      ? []
      : [`- ${writer.name.replaceAll(lineBreak, ' ')} wrote:`, quote(body)],
  );
  return [
    'Review feedback on a workspace diff',
    `Repository: ${repositoryName.replaceAll(lineBreak, ' ')}`,
    `Path: ${anchor.path.replaceAll(lineBreak, ' ')}`,
    `Selection: ${reviewAnchorLabel(anchor)}`,
    quote(anchor.quote),
    ...(comments.length > 0 ? ['', 'Comments:', ...comments] : []),
    ...(senderNote ? ['', 'Note from sender:', quote(senderNote)] : []),
  ]
    .join('\n')
    .trimEnd();
}
