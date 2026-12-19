import {
  formatReviewThreadPrompt,
  MAX_PROMPT_LENGTH,
  MAX_REVIEW_THREAD_COMMENT_LENGTH,
  ReviewThreadConflictSchema,
} from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiRequestError, errorMessage } from '../../../../lib/http';
import { Button } from '../../../../ui/Button';
import { Modal } from '../../../../ui/Modal';
import { Textarea } from '../../../../ui/Textarea';
import { fetchReviewThreads, sendReviewThread } from './api';
import type { ReviewSendTarget } from './ReviewThreadCard';

/**
 * Lets the sender approve the exact workspace review message before queueing it.
 * @param props - Session, discussion or selection, and modal callbacks.
 * @returns The prompt confirmation dialog.
 */
export function SendReviewThreadDialog({
  sessionId,
  target,
  repositoryName,
  onClose,
  onSent,
}: {
  sessionId: string;
  target: ReviewSendTarget;
  repositoryName: string;
  onClose: () => void;
  onSent: () => void;
}) {
  const [note, setNote] = useState('');
  const [snapshot, setSnapshot] = useState({ target, repositoryName });
  const comments = 'id' in snapshot.target ? snapshot.target.comments : [];
  const preview = formatReviewThreadPrompt(
    { anchor: snapshot.target.anchor, comments },
    note,
    snapshot.repositoryName,
  );
  const send = useMutation({
    mutationFn: (confirmation: { note: string; preview: string }) =>
      sendReviewThread(sessionId, snapshot.target, confirmation),
    onSuccess: onSent,
  });
  const conflict =
    send.error instanceof ApiRequestError &&
    ReviewThreadConflictSchema.safeParse(send.error.body).success;
  const refresh = useMutation({
    mutationFn: async () => {
      const current = await fetchReviewThreads(sessionId);
      const repository = current.repositories.find(({ id }) => id === target.anchor.repository);
      if (repository === undefined) throw new Error('Repository no longer available.');
      const latest =
        'id' in target ? current.threads.find((thread) => thread.id === target.id) : target;
      if (latest === undefined) throw new Error('Review thread no longer available.');
      return { target: latest, repositoryName: repository.name };
    },
    onSuccess: (latest) => {
      setSnapshot(latest);
      send.reset();
    },
  });
  const busy = send.isPending || refresh.isPending;
  const tooLong = preview.length > MAX_PROMPT_LENGTH;
  const canSend = !tooLong && !conflict && !busy;
  return (
    <Modal
      open
      onClose={onClose}
      dismissible={!busy}
      showCloseButton={false}
      title="Ask the agent"
      className="max-w-[520px]"
    >
      <form
        className="grid min-w-0 gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSend) send.mutate({ note, preview });
        }}
      >
        <pre
          aria-label="Message preview"
          tabIndex={0}
          className="mono m-0 max-h-52 overflow-auto rounded-control border border-line bg-surface p-3 text-secondary whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {preview}
        </pre>
        <Textarea
          label="Note (optional)"
          maxLength={MAX_REVIEW_THREAD_COMMENT_LENGTH}
          value={note}
          disabled={busy}
          onChange={(event) => {
            setNote(event.target.value);
          }}
        />
        {tooLong && (
          <p role="alert" className="text-secondary text-red">
            This discussion is too long to send as one prompt.
          </p>
        )}
        {send.isError && (
          <p role="alert" className="text-secondary text-red">
            {errorMessage(send.error)}
          </p>
        )}
        {refresh.isError && (
          <p role="alert" className="text-secondary text-red">
            {errorMessage(refresh.error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {conflict && (
            <Button
              touchTarget
              disabled={busy}
              onClick={() => {
                refresh.mutate();
              }}
            >
              {refresh.isPending ? 'Refreshing…' : 'Refresh preview'}
            </Button>
          )}
          <Button touchTarget variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button touchTarget variant="primary" type="submit" disabled={!canSend}>
            {send.isPending ? 'Sending…' : 'Send to agent'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
