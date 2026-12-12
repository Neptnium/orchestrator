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
  // Lines are counted from a stream, only as far as the furthest line
  // asked for in each file: a large file is never read whole.
  const furthest = new Map<string, number>();
  for (const comment of comments) {
    const oid = blobs.get(comment.path);
    if (oid !== undefined && comment.line !== null) {
      furthest.set(oid, Math.max(furthest.get(oid) ?? 0, comment.line));
    }
  }
  const lineCounts = new Map<string, number>();
  for (const [oid, limit] of furthest) {
    lineCounts.set(oid, await countLinesUpTo(dir, oid, limit, signal));
  }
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
    // Below the furthest line asked for, the count is exact.
    const count = lineCounts.get(oid) ?? 0;
    if (comment.line > count) {
      problems.push(
        `comments[${String(index)}].line: ${comment.path} has ${String(count)} line${count === 1 ? '' : 's'} in ${short}, not ${String(comment.line)}`,
      );
    }
  }
  return problems;
}

/**
 * Counts the lines of a blob, streaming it, up to a limit.
 *
 * @param dir - The clone.
 * @param oid - The blob.
 * @param limit - Stop counting once the blob has this many lines.
 * @param signal - Aborts git.
 * @returns The number of lines (a last line without a newline counts), or
 *   `limit` when the blob has at least that many.
 * @throws GitCommandError when git fails.
 */
async function countLinesUpTo(
  dir: string,
  oid: string,
  limit: number,
  signal?: AbortSignal,
): Promise<number> {
  // An object: the stream callback updates it after this function's own checks.
  const seen = { newlines: 0, pending: false };
  await runGit(['cat-file', 'blob', oid], {
    cwd: dir,
    signal,
    onStdout: (chunk) => {
      for (const byte of chunk) {
        if (byte === 0x0a) {
          seen.newlines += 1;
          seen.pending = false;
          if (seen.newlines >= limit) return true;
        } else {
          seen.pending = true;
        }
      }
      return false;
    },
  });
  return Math.min(limit, seen.newlines + (seen.pending ? 1 : 0));
}
