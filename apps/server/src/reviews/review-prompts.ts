import { MAX_PROMPT_LENGTH, type ReviewRun } from '@app/protocol';

/** Runner tool for the reviewer to submit its verdict, summary and comments. */
export const SUBMIT_REVIEW_TOOL = 'submit_review';

/**
 * Writes the reviewer's instructions for the pinned pull request head.
 * @param run - Pull request metadata captured at request time.
 * @returns A review prompt suitable for the runner command.
 */
export function reviewRequestText(
  run: Pick<ReviewRun, 'pullRequestNumber' | 'headCommit'>,
): string {
  return [
    `Review pull request #${String(run.pullRequestNumber)} at head commit ${run.headCommit}.`,
    'Inspect the changes at that commit and report concrete issues with the changed code.',
    `Submit your verdict (approved or changes_requested), summary, and file comments with the ${SUBMIT_REVIEW_TOOL} tool.`,
    'Give each comment a repository-relative path, a 1-based line or null for the whole file, a body, and a severity (blocking, suggestion, or nit). An approval cannot include blocking comments.',
  ].join('\n\n');
}

/**
 * Formats complete comments in review order within the protocol prompt limit.
 * @param run - Completed review.
 * @returns Prompt text and number of comments included.
 */
export function reviewCommentsPrompt(
  run: Pick<ReviewRun, 'pullRequestNumber' | 'summary' | 'comments'>,
): { text: string; commentCount: number } {
  let text = `Review of pull request #${String(run.pullRequestNumber)}\n\nSummary:\n${run.summary ?? ''}`;
  let commentCount = 0;
  for (const comment of run.comments) {
    const location =
      comment.line === null ? comment.path : `${comment.path}:${String(comment.line)}`;
    const block = `\n\n${location} [${comment.severity}]\n${comment.body}`;
    const left = omitted(run.comments.length - commentCount - 1);
    if (text.length + block.length + left.length > MAX_PROMPT_LENGTH) break;
    text += block;
    commentCount++;
  }
  return { text: text + omitted(run.comments.length - commentCount), commentCount };
}

function omitted(count: number): string {
  return count === 0 ? '' : `\n\n${String(count)} left out`;
}
