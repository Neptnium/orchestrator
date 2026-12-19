import {
  MAX_REVIEW_THREAD_COMMENT_LENGTH,
  reviewAnchorLabel,
  type ReviewAnchor,
  type ReviewThread,
  type UpdateReviewThread,
} from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { formatRelativeTime } from '../../../../lib/format';
import { errorMessage } from '../../../../lib/http';
import { Button } from '../../../../ui/Button';
import { Textarea } from '../../../../ui/Textarea';
import { updateReviewThread } from './api';

/** Either a persisted thread or a selection the sender is about to discuss. */
export type ReviewSendTarget = ReviewThread | { anchor: ReviewAnchor };

/** Session-scoped discussion actions shared by inline and outdated thread cards. */
export interface ReviewDiscussionControls {
  sessionId: string;
  viewerId: string | undefined;
  canModerate: boolean;
  canSend: boolean;
  onChanged: () => void;
  onSend: (target: ReviewSendTarget) => void;
}

/**
 * Focused editor for a new comment, reply or edit.
 * @param props - Labels, draft and save callbacks.
 * @returns The inline editor.
 */
export function ReviewCommentForm({
  label,
  action,
  initial = '',
  pending,
  error,
  onSubmit,
  onCancel,
}: {
  label: string;
  action: string;
  initial?: string;
  pending: boolean;
  error: unknown;
  onSubmit: (body: string) => void;
  onCancel: () => void;
}) {
  const [body, setBody] = useState(initial);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const trigger = document.activeElement;
    const field = input.current;
    field?.focus();
    return () => {
      if (
        (document.activeElement === field || document.activeElement === document.body) &&
        trigger instanceof HTMLElement &&
        trigger.isConnected
      )
        trigger.focus();
    };
  }, []);
  const valid = body.trim() !== '';
  return (
    <form
      className="grid gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !pending) onSubmit(body);
      }}
    >
      <Textarea
        ref={input}
        label={label}
        maxLength={MAX_REVIEW_THREAD_COMMENT_LENGTH}
        rows={2}
        value={body}
        disabled={pending}
        onChange={(event) => {
          setBody(event.target.value);
        }}
      />
      {error !== null && (
        <p role="alert" className="text-secondary text-red">
          {errorMessage(error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-1">
        <Button touchTarget disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button touchTarget type="submit" variant="primary" disabled={!valid || pending}>
          {pending ? 'Saving…' : action}
        </Button>
      </div>
    </form>
  );
}

/**
 * Renders a review discussion and its reply, moderation and delivery actions.
 * @param props - Stored discussion, display position and session permissions.
 * @returns The inline or outdated thread card.
 */
export function ReviewThreadCard({
  thread,
  controls,
  position,
  outdated = false,
  showPath = false,
}: {
  thread: ReviewThread;
  controls: ReviewDiscussionControls;
  position?: Pick<ReviewAnchor, 'start' | 'end'>;
  outdated?: boolean;
  showPath?: boolean;
}) {
  const [editor, setEditor] = useState<string>();
  const change = useMutation({
    mutationFn: (input: UpdateReviewThread) =>
      updateReviewThread(controls.sessionId, thread.id, input),
    onSuccess: () => {
      setEditor(undefined);
      controls.onChanged();
    },
  });
  const choose = (value: string | undefined): void => {
    change.reset();
    setEditor(value);
  };
  const renderedAnchor = { ...thread.anchor, ...position };
  const resolved = thread.resolvedAt !== null;

  return (
    <article
      aria-label={`Review thread on ${thread.anchor.path}, ${reviewAnchorLabel(renderedAnchor)}`}
      className="my-1.5 grid min-w-0 gap-2 rounded-control border border-line bg-surface px-2.5 py-2 text-secondary text-ink"
    >
      <header className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {showPath && (
          <span className="mono max-w-full truncate text-ink-2" title={thread.anchor.path}>
            {thread.anchor.path}
          </span>
        )}
        <span className="text-ink-3">{reviewAnchorLabel(renderedAnchor)}</span>
        {resolved && <span className="text-green">Resolved</span>}
        {thread.sentAt !== null && (
          <span className="text-ink-3" title={thread.sentAt}>
            Sent {thread.sentBy === null ? '' : `by ${thread.sentBy.name} `}
            {formatRelativeTime(thread.sentAt)}
          </span>
        )}
      </header>
      {outdated && (
        <blockquote className="mono m-0 max-h-28 overflow-auto border-l-2 border-line pl-2 whitespace-pre-wrap text-ink-3 [overflow-wrap:anywhere]">
          {thread.anchor.quote || 'Empty line'}
        </blockquote>
      )}
      {thread.comments.map((comment) => {
        const mine = comment.author.id !== null && comment.author.id === controls.viewerId;
        return (
          <div
            className="grid min-w-0 gap-1 border-t border-line pt-2 first:border-t-0"
            key={comment.id}
          >
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <strong className="max-w-full truncate font-semibold">{comment.author.name}</strong>
              <time dateTime={comment.createdAt} title={comment.createdAt} className="text-ink-3">
                {formatRelativeTime(comment.createdAt)}
              </time>
              {comment.editedAt !== null && !comment.deleted && (
                <span className="text-ink-3">Edited</span>
              )}
            </div>
            {editor === comment.id ? (
              <ReviewCommentForm
                label="Edit comment"
                action="Save"
                initial={comment.body ?? ''}
                pending={change.isPending}
                error={change.error}
                onSubmit={(body) => {
                  change.mutate({ operation: 'edit', commentId: comment.id, body });
                }}
                onCancel={() => {
                  choose(undefined);
                }}
              />
            ) : (
              <p className="m-0 whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">
                {comment.deleted ? 'Comment deleted' : comment.body}
              </p>
            )}
            {!comment.deleted && (mine || controls.canModerate) && (
              <div className="flex flex-wrap">
                {mine && (
                  <Button
                    touchTarget
                    disabled={change.isPending || editor === comment.id}
                    aria-label={`Edit comment by ${comment.author.name}`}
                    onClick={() => {
                      choose(comment.id);
                    }}
                  >
                    Edit
                  </Button>
                )}
                <Button
                  touchTarget
                  disabled={change.isPending}
                  aria-label={`Delete comment by ${comment.author.name}`}
                  onClick={() => {
                    change.mutate({ operation: 'delete', commentId: comment.id });
                  }}
                >
                  Delete
                </Button>
              </div>
            )}
          </div>
        );
      })}
      {editor === 'reply' && (
        <ReviewCommentForm
          label="Reply"
          action="Post reply"
          pending={change.isPending}
          error={change.error}
          onSubmit={(body) => {
            change.mutate({ operation: 'reply', body });
          }}
          onCancel={() => {
            choose(undefined);
          }}
        />
      )}
      {editor === undefined && change.isError && (
        <p role="alert" className="text-red">
          {errorMessage(change.error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end">
        {controls.viewerId !== undefined && (
          <>
            {!resolved && (
              <Button
                touchTarget
                disabled={change.isPending || editor === 'reply'}
                onClick={() => {
                  choose('reply');
                }}
              >
                Reply
              </Button>
            )}
            <Button
              touchTarget
              disabled={change.isPending}
              onClick={() => {
                change.mutate({ operation: resolved ? 'reopen' : 'resolve' });
              }}
            >
              {resolved ? 'Reopen' : 'Resolve'}
            </Button>
          </>
        )}
        {controls.canSend && (
          <Button
            touchTarget
            onClick={() => {
              controls.onSend(thread);
            }}
          >
            Ask the agent
          </Button>
        )}
      </div>
    </article>
  );
}

/**
 * Keeps discussions available when their original lines cannot be placed.
 * @param props - Threads outside the current patch and action permissions.
 * @returns A grouped set of discussion cards with original quotes.
 */
export function OutdatedReviewThreads({
  threads,
  controls,
  title = 'Outdated',
}: {
  threads: ReviewThread[];
  controls: ReviewDiscussionControls;
  title?: string;
}) {
  if (threads.length === 0) return null;
  return (
    <section className="border-t border-line px-2 py-2" aria-label={title}>
      <h3 className="m-0 text-ui font-medium text-ink">{title}</h3>
      {threads.map((thread) => (
        <ReviewThreadCard key={thread.id} thread={thread} controls={controls} outdated showPath />
      ))}
    </section>
  );
}
