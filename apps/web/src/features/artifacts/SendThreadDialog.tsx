import {
  artifactCommentsPath,
  ARTIFACT_THREAD_CHANGED,
  CommandAcceptedSchema,
  formatArtifactThreadPrompt,
  MAX_ARTIFACT_COMMENT_LENGTH,
  MAX_PROMPT_LENGTH,
  type Artifact,
  type ArtifactCommentThread,
} from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, ApiRequestError, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { Textarea } from '../../ui/Textarea';

/**
 * Previews a thread as a session prompt and allows the sender to add context.
 * @param props - Artifact, thread, refresh and completion handlers.
 * @returns The send confirmation dialog.
 */
export function SendThreadDialog({
  artifact,
  thread,
  onClose,
  onRefresh,
  onSent,
}: {
  artifact: Artifact;
  thread: ArtifactCommentThread;
  onClose: () => void;
  onRefresh: () => Promise<ArtifactCommentThread>;
  onSent: () => void;
}) {
  const [note, setNote] = useState('');
  const [snapshot, setSnapshot] = useState(thread);
  const text = formatArtifactThreadPrompt(artifact, snapshot, note);
  const hasComments = snapshot.comments.some((comment) => !comment.deleted);
  const tooLong = text.length > MAX_PROMPT_LENGTH;
  const send = useMutation({
    mutationFn: (confirmation: { note: string; preview: string }) =>
      apiJson(
        'POST',
        `${artifactCommentsPath(artifact.id, thread.id)}/send`,
        CommandAcceptedSchema,
        confirmation,
      ),
    onSuccess: onSent,
  });

  const conflict =
    send.error instanceof ApiRequestError &&
    send.error.status === 409 &&
    typeof send.error.body === 'object' &&
    send.error.body !== null &&
    'code' in send.error.body &&
    send.error.body.code === ARTIFACT_THREAD_CHANGED;
  const refresh = useMutation({
    mutationFn: onRefresh,
    onSuccess: (latest) => {
      setSnapshot(latest);
      send.reset();
    },
  });
  const busy = send.isPending || refresh.isPending;
  const canSend = !busy && !conflict && !tooLong && hasComments;

  return (
    <Modal
      open
      onClose={onClose}
      dismissible={!busy}
      showCloseButton={false}
      title="Send to agent"
      className="max-w-[520px]"
    >
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSend) send.mutate({ note, preview: text });
        }}
      >
        <p className="text-secondary text-ink-3">
          Queue this thread in the session that created the artifact.
        </p>
        <pre
          aria-label="Message preview"
          className="m-0 max-h-52 overflow-auto rounded-control border border-line bg-surface p-3 text-secondary whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {text}
        </pre>
        <Textarea
          label="Note (optional)"
          maxLength={MAX_ARTIFACT_COMMENT_LENGTH}
          value={note}
          onChange={(event) => {
            setNote(event.target.value);
          }}
        />
        {tooLong && (
          <p role="alert" className="text-secondary text-ink-2">
            This thread is too long to send as one prompt.
          </p>
        )}
        {!hasComments && (
          <p role="status" className="text-secondary text-ink-2">
            The thread has no comments to send.
          </p>
        )}
        {send.isError && (
          <p role="alert" className="text-secondary text-ink-2">
            {errorMessage(send.error)}
          </p>
        )}
        {refresh.isError && (
          <p role="alert" className="text-secondary text-ink-2">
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
          <Button variant="secondary" touchTarget disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" touchTarget disabled={!canSend}>
            {send.isPending ? 'Sending…' : 'Send to agent'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
