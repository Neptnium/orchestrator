import type { ReviewComment } from '@app/protocol';
import { useId, useState } from 'react';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import { StatusDot } from '../../../../ui/StatusDot';
import { TONE_TEXT_CLASS } from '../../../../ui/tone';
import { REVIEW_SEVERITY_LABELS, REVIEW_SEVERITY_TONES, groupCommentsByFile } from './review-state';
import { ReviewMarkdown } from './ReviewMarkdown';

/** A comment body longer than this, in characters or lines, starts folded ("Show more"). */
const LONG_BODY_CHARS = 480;

/** Lines from which a comment body starts folded. */
const LONG_BODY_LINES = 7;

/** Classes widening a small control's hit area to 40px on phones, without moving it. */
export const PHONE_HIT_AREA =
  "mobile:relative mobile:before:absolute mobile:before:-inset-x-1 mobile:before:-inset-y-2.5 mobile:before:content-['']";

/**
 * Tells whether a comment body starts folded.
 *
 * @param body - Markdown body.
 * @returns True when it is long.
 */
export function isLongComment(body: string): boolean {
  return body.length > LONG_BODY_CHARS || body.split('\n').length > LONG_BODY_LINES;
}

/** Props of {@link FileLink}. */
interface FileLinkProps {
  /** File, relative to the repository root. */
  path: string;
  /** Opens it in the Files tab; null when that tab is not available (a plain chip then). */
  onOpen: ((path: string) => void) | null;
}

/**
 * The file a group of comments is about: SPEC's file chip (code ink, file
 * icon, ellipsis), a button opening the file in the Files tab when it can.
 *
 * @param props - Path and opener.
 * @returns The chip.
 */
function FileLink({ path, onOpen }: FileLinkProps) {
  const look =
    'mono inline-flex max-w-full min-w-0 items-center gap-[5px] rounded-chip bg-code-bg px-1.5 py-px text-[12.5px]/[18px] text-code-ink';
  const content = (
    <>
      <Icon name="file" size={12} className="flex-none" />
      <span className="clip">{path}</span>
    </>
  );
  if (onOpen === null) {
    return (
      <span className={look} title={path}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      title={path}
      aria-label={`Open ${path} in Files`}
      onClick={() => {
        onOpen(path);
      }}
      className={cx(look, 'border-0 text-left hover:underline', PHONE_HIT_AREA)}
    >
      {content}
    </button>
  );
}

/** Props of {@link SeverityMark}. */
interface SeverityMarkProps {
  /** The comment's severity. */
  severity: ReviewComment['severity'];
}

/**
 * How much a comment weighs: a 6px dot and the severity's name, 12px 500 in
 * its hue (red blocking, blue suggestion, grey nit).
 *
 * @param props - Severity.
 * @returns The mark.
 */
function SeverityMark({ severity }: SeverityMarkProps) {
  const tone = REVIEW_SEVERITY_TONES[severity];
  return (
    <span className={cx('inline-flex items-center gap-1 font-medium', TONE_TEXT_CLASS[tone])}>
      <StatusDot tone={tone} size={6} />
      {REVIEW_SEVERITY_LABELS[severity]}
    </span>
  );
}

/** Props of {@link CommentBody}. */
interface CommentBodyProps {
  /** Markdown body. */
  body: string;
}

/**
 * A comment's text, folded to seven lines with "Show more" when it is long.
 *
 * @param props - Body.
 * @returns The text.
 */
function CommentBody({ body }: CommentBodyProps) {
  const long = isLongComment(body);
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex flex-col items-start gap-1">
      <div
        id={id}
        className={cx(
          'w-full',
          long &&
            !open &&
            'max-h-[126px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_65%,transparent)]',
        )}
      >
        <ReviewMarkdown text={body} className="text-ink" />
      </div>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => {
            setOpen(!open);
          }}
          className={cx(
            'inline-flex items-center gap-1 rounded-control border-0 bg-transparent p-0 text-secondary text-ink-3 hover:text-ink-2',
            PHONE_HIT_AREA,
          )}
        >
          {open ? 'Show less' : 'Show more'}
          <Icon name={open ? 'chevron-up' : 'chevron-down'} size={12} />
        </button>
      )}
    </div>
  );
}

/** Props of {@link ReviewComments}. */
export interface ReviewCommentsProps {
  /** The review's comments, in the reviewer's order. */
  comments: readonly ReviewComment[];
  /** Opens a file in the Files tab; null when that tab is not available. */
  onOpenFile: ((path: string) => void) | null;
}

/**
 * A review's comments grouped by file (`groupCommentsByFile`): the file's
 * chip, then each comment with its line, severity and body.
 *
 * @param props - Comments and file opener.
 * @returns The list, or nothing without comments.
 */
export function ReviewComments({ comments, onOpenFile }: ReviewCommentsProps) {
  if (comments.length === 0) return null;
  return (
    <ul aria-label="Comments" className="m-0 flex list-none flex-col gap-3.5 p-0">
      {groupCommentsByFile(comments).map((group) => (
        <li key={group.path} className="flex min-w-0 flex-col items-start gap-2">
          <FileLink path={group.path} onOpen={onOpenFile} />
          <ul className="m-0 flex w-full list-none flex-col gap-2.5 p-0">
            {group.comments.map((comment, index) => (
              <li key={index} className="flex min-w-0 flex-col gap-1">
                <span className="flex items-center gap-2 text-meta">
                  <span className="mono num text-ink-3">
                    {comment.line === null ? 'Whole file' : `Line ${String(comment.line)}`}
                  </span>
                  <SeverityMark severity={comment.severity} />
                </span>
                <CommentBody body={comment.body} />
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}
