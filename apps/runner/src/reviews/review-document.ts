import {
  consistentReviewResult,
  MAX_REVIEW_COMMENTS,
  MAX_REVIEW_SUMMARY_LENGTH,
  ReviewCommentSchema,
  ReviewVerdictSchema,
  type ReviewComment,
  type ReviewVerdict,
} from '@app/protocol';
import { z } from 'zod';
import { runGit } from '../git/git-command.js';

/*
 * The review an agent submits with `submit_review`: a JSON document, checked
 * here with the protocol's schemas and limits, then against the reviewed
 * commit (paths and lines). The problems found are reported together, in
 * words an agent can act on (a check that depends on another one passing,
 * such as a path's format, may only report on the next try).
 */

/**
 * Schema of the document `submit_review` reads.
 *
 * @remarks
 * The protocol's review result (`reviewResultShape`) with two conveniences:
 * `summary` and `comments` may be left out (empty), and a comment's `line`
 * may be left out (the whole file). Unknown fields are refused, so a
 * misspelt field (`level` for `severity`) is an error, not a silent loss.
 */
export const ReviewDocumentSchema = z.strictObject({
  verdict: ReviewVerdictSchema,
  summary: z.string().max(MAX_REVIEW_SUMMARY_LENGTH).default(''),
  comments: z
    .array(
      ReviewCommentSchema.extend({ line: ReviewCommentSchema.shape.line.default(null) }).strict(),
    )
    .max(MAX_REVIEW_COMMENTS)
    .default([]),
});

/** A review as the agent submitted it, after parsing. */
export interface ReviewDocument {
  /** The verdict. */
  verdict: ReviewVerdict;
  /** The summary (Markdown). */
  summary: string;
  /** The comments, in the agent's order. */
  comments: ReviewComment[];
}

/** Outcome of {@link parseReviewDocument}. */
export type ParsedReviewDocument =
  | {
      /** The document is a valid review. */
      ok: true;
      /** The review. */
      review: ReviewDocument;
    }
  | {
      /** The document is not a valid review. */
      ok: false;
      /** The problems found, one line each. */
      problems: string[];
    };

/**
 * Parses and checks a review document: JSON, the protocol's schemas and
 * limits, and the rule that an approval has no blocking comment.
 *
 * @param text - The document, as the agent wrote it.
 * @returns The review, or the problems found.
 */
export function parseReviewDocument(text: string): ParsedReviewDocument {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    return {
      ok: false,
      problems: [
        `The review is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const parsed = ReviewDocumentSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map((issue) => {
        const where = issue.path
          .map((part) => (typeof part === 'number' ? `[${String(part)}]` : `.${String(part)}`))
          .join('');
        return `${where === '' ? 'review' : where.replace(/^\./, '')}: ${issue.message}`;
      }),
    };
  }
  const review = parsed.data;
  if (!consistentReviewResult(review)) {
    return {
      ok: false,
      problems: [
        'verdict: an approval cannot have a blocking comment; use "changes_requested" or lower the severity',
      ],
    };
  }
  return { ok: true, review };
}

/**
 * Checks the comments of a review against the reviewed commit: each path is
 * a file of that commit, and each line exists in it.
 *
 * @remarks
 * Reads the commit's tree (`git ls-tree -z`, exact paths) and blobs
 * (`git cat-file blob`), not the working tree, so a checkout the agent
 * changed meanwhile does not matter. A path names a file when the commit
 * has a blob there (a regular file or a symbolic link).
 *
 * @param dir - The clone.
 * @param commit - The reviewed commit.
 * @param comments - The comments.
 * @param signal - Aborts the git commands.
 * @returns One line per problem; empty when every comment points into the commit.
 * @throws GitCommandError when git fails.
 */
export async function checkCommentLocations(
  dir: string,
  commit: string,
  comments: readonly ReviewComment[],
  signal?: AbortSignal,
): Promise<string[]> {
  if (comments.length === 0) return [];
  const paths = [...new Set(comments.map((comment) => comment.path))];
  // NUL-separated records with exact, unquoted paths, matched by name: a path
  // with a space or a newline, or one that looks like git's output, cannot
  // be mistaken for another. Literal pathspecs: no glob or magic.
  const listing = await runGit(
    ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ...paths],
    { cwd: dir, signal },
  );
  const blobs = new Map<string, string>();
  for (const record of listing.stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [, type, oid] = record.slice(0, tab).split(' ');
    if (type === 'blob' && oid !== undefined) blobs.set(record.slice(tab + 1), oid);
  }
  const lineCounts = new Map<string, number>();
  const problems: string[] = [];
  const short = commit.slice(0, 12);
  for (const [index, comment] of comments.entries()) {
    const oid = blobs.get(comment.path);
    if (oid === undefined) {
      problems.push(
        `comments[${String(index)}].path: ${comment.path} is not a file of the reviewed commit ${short}`,
      );
      continue;
    }
    if (comment.line === null) continue;
    let count = lineCounts.get(oid);
    if (count === undefined) {
      const content = await runGit(['cat-file', 'blob', oid], { cwd: dir, signal });
      count = countLines(content.stdout);
      lineCounts.set(oid, count);
    }
    if (comment.line > count) {
      problems.push(
        `comments[${String(index)}].line: ${comment.path} has ${String(count)} line${count === 1 ? '' : 's'} in ${short}, not ${String(comment.line)}`,
      );
    }
  }
  return problems;
}

/**
 * Counts the lines of a file's content.
 *
 * @param text - The content.
 * @returns The number of lines; a last line without a newline counts.
 */
function countLines(text: string): number {
  if (text === '') return 0;
  const newlines = text.split('\n').length - 1;
  return text.endsWith('\n') ? newlines : newlines + 1;
}
