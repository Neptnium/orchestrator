import {
  artifactCommentsPath,
  CommandAcceptedSchema,
  formatArtifactThreadPrompt,
  MAX_ARTIFACT_COMMENT_LENGTH,
  MAX_PROMPT_LENGTH,
  type Artifact,
  type ArtifactCommentThread,
} from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { apiJson, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Modal } from '../../ui/Modal';
import { Textarea } from '../../ui/Textarea';

/**
 * Previews a thread as a session prompt and allows the sender to add context.
 * @param props - Artifact, thread and completion handlers.
 * @returns The send confirmation dialog.
 */
export function SendThreadDialog({
  artifact,
  thread,
  onClose,
  onSent,
}: {
  artifact: Artifact;
  thread: ArtifactCommentThread;
  onClose: () => void;
  onSent: () => void;
}) {
  const [note, setNote] = useState('');
  const text = formatArtifactThreadPrompt(artifact, thread, note);
  const tooLong = text.length > MAX_PROMPT_LENGTH;
  const send = useMutation({
    mutationFn: () =>
      apiJson(
        'POST',
        `${artifactCommentsPath(artifact.id, thread.id)}/send`,
        CommandAcceptedSchema,
        { note },
      ),
    onSuccess: onSent,
  });

  return (
    <Modal
      open
      onClose={onClose}
      dismissible={!send.isPending}
      showCloseButton={false}
      title="Send to agent"
      className="max-w-[520px]"
    >
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!send.isPending && !tooLong) send.mutate();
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
        {send.isError && (
          <p role="alert" className="text-secondary text-ink-2">
            {errorMessage(send.error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" touchTarget disabled={send.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" touchTarget disabled={send.isPending || tooLong}>
            {send.isPending ? 'Sending…' : 'Send to agent'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
