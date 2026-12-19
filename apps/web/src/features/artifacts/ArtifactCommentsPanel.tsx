import {
  artifactAnchorLabel,
  artifactCommentsPath,
  ArtifactCommentsSchema,
  MAX_ARTIFACT_COMMENT_LENGTH,
  type Artifact,
  type ArtifactAnchor,
  type ArtifactComment,
  type ArtifactCommentThread,
  type UpdateArtifactThread,
} from '@app/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { formatDateTime } from '../../lib/format';
import { apiJson, apiVoid, errorMessage } from '../../lib/http';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import { meQuery } from '../auth/queries';
import { Loading } from '../automations/PageLayout';
import { SendThreadDialog } from './SendThreadDialog';

function CommentForm({
  label,
  submitLabel,
  initial = '',
  onSubmit,
  onCancel,
}: {
  label: string;
  submitLabel: string;
  initial?: string;
  onSubmit: (body: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const [body, setBody] = useState(initial);
  const submit = useMutation({
    mutationFn: onSubmit,
    onSuccess: () => {
      setBody('');
    },
  });

  return (
    <form
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (body.trim() !== '' && !submit.isPending) submit.mutate(body.trim());
      }}
    >
      <Textarea
        label={label}
        rows={2}
        maxLength={MAX_ARTIFACT_COMMENT_LENGTH}
        value={body}
        onChange={(event) => {
          setBody(event.target.value);
        }}
      />
      {submit.isError && (
        <p role="alert" className="text-secondary text-ink-2">
          {errorMessage(submit.error)}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-1">
        {onCancel && (
          <Button
            variant="secondary"
            size="sm"
            touchTarget
            disabled={submit.isPending}
            onClick={onCancel}
          >
            Cancel
          </Button>
        )}
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          touchTarget
          disabled={body.trim() === '' || submit.isPending}
        >
          {submit.isPending ? 'Saving…' : submitLabel}
        </Button>
      </div>
    </form>
  );
}

function CommentRow({
  comment,
  canEdit,
  canDelete,
  update,
}: {
  comment: ArtifactComment;
  canEdit: boolean;
  canDelete: boolean;
  update: (input: UpdateArtifactThread) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const remove = useMutation({
    mutationFn: () => update({ operation: 'delete', commentId: comment.id }),
  });
  return (
    <li className="grid gap-1 rounded-control bg-surface px-2.5 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 text-meta text-ink-3">
        <span className="font-medium text-ink [overflow-wrap:anywhere]">{comment.author.name}</span>
        <time dateTime={comment.createdAt}>{formatDateTime(comment.createdAt)}</time>
        {comment.editedAt && !comment.deleted && <span>Edited</span>}
      </div>
      {comment.body === null ? (
        <p className="text-secondary text-ink-3">Comment deleted</p>
      ) : editing ? (
        <CommentForm
          label="Edit comment"
          submitLabel="Save edit"
          initial={comment.body}
          onCancel={() => {
            setEditing(false);
          }}
          onSubmit={async (body) => {
            await update({ operation: 'edit', commentId: comment.id, body });
            setEditing(false);
          }}
        />
      ) : (
        <>
          <p className="text-secondary whitespace-pre-wrap [overflow-wrap:anywhere]">
            {comment.body}
          </p>
          {(canEdit || canDelete) && (
            <div className="flex flex-wrap gap-1">
              {canEdit && (
                <Button
                  size="xs"
                  touchTarget
                  onClick={() => {
                    setEditing(true);
                  }}
                >
                  Edit
                </Button>
              )}
              {canDelete && (
                <Button
                  size="xs"
                  touchTarget
                  disabled={remove.isPending}
                  onClick={() => {
                    remove.mutate();
                  }}
                >
                  Delete
                </Button>
              )}
            </div>
          )}
          {remove.isError && (
            <p role="alert" className="text-secondary text-ink-2">
              {errorMessage(remove.error)}
            </p>
          )}
        </>
      )}
    </li>
  );
}

function Thread({
  thread,
  artifact,
  viewer,
  canModerate,
  canSend,
  onLocate,
  refresh,
  reloadThread,
}: {
  thread: ArtifactCommentThread;
  artifact: Artifact;
  viewer: string | undefined;
  canModerate: boolean;
  canSend: boolean;
  onLocate: (anchor: ArtifactAnchor) => void;
  refresh: () => Promise<void>;
  reloadThread: (id: string) => Promise<ArtifactCommentThread>;
}) {
  const [sending, setSending] = useState(false);
  const [replying, setReplying] = useState(false);
  const [sent, setSent] = useState(false);
  const resolved = thread.resolvedAt !== null;

  async function update(input: UpdateArtifactThread) {
    await apiVoid('PATCH', artifactCommentsPath(artifact.id, thread.id), input);
    await refresh();
  }

  const resolution = useMutation({
    mutationFn: () => update({ operation: resolved ? 'reopen' : 'resolve' }),
  });

  return (
    <li className="grid gap-2 rounded-card border border-line p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <Button
          size="xs"
          touchTarget
          className="font-medium"
          onClick={() => {
            onLocate(thread.anchor);
          }}
        >
          {artifactAnchorLabel(thread.anchor)}
        </Button>
        {resolved && <span className="px-2 text-meta text-ink-3">Resolved</span>}
      </div>
      {thread.anchor.kind === 'lines' && (
        <blockquote className="m-0 max-h-24 overflow-auto border-l-2 border-line pl-2 text-meta whitespace-pre-wrap text-ink-3 [overflow-wrap:anywhere]">
          {thread.anchor.quote}
        </blockquote>
      )}
      <ul className="grid gap-1.5">
        {thread.comments.map((comment) => (
          <CommentRow
            key={comment.id}
            comment={comment}
            canEdit={viewer === comment.author.id}
            canDelete={canModerate || viewer === comment.author.id}
            update={update}
          />
        ))}
      </ul>
      {thread.sent !== null && (
        <p className="text-meta text-ink-3 [overflow-wrap:anywhere]">
          Sent by {thread.sent.by.name} ·{' '}
          <time dateTime={thread.sent.at}>{formatDateTime(thread.sent.at)}</time>
        </p>
      )}
      {sent && (
        <p role="status" className="text-meta text-ink-3">
          Queued in the session.
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        <Button
          size="xs"
          touchTarget
          onClick={() => {
            setReplying((value) => !value);
          }}
          aria-expanded={replying}
        >
          Reply
        </Button>
        <Button
          size="xs"
          touchTarget
          disabled={resolution.isPending}
          onClick={() => {
            resolution.mutate();
          }}
        >
          {resolved ? 'Reopen' : 'Resolve'}
        </Button>
        {canSend && thread.comments.some((comment) => !comment.deleted) && (
          <Button
            size="xs"
            touchTarget
            onClick={() => {
              setSending(true);
            }}
          >
            Send to agent
          </Button>
        )}
      </div>
      {resolution.isError && (
        <p role="alert" className="text-secondary text-ink-2">
          {errorMessage(resolution.error)}
        </p>
      )}
      {replying && (
        <CommentForm
          label="Reply"
          submitLabel="Post reply"
          onCancel={() => {
            setReplying(false);
          }}
          onSubmit={async (body) => {
            await update({ operation: 'reply', body });
            setReplying(false);
          }}
        />
      )}
      {sending && (
        <SendThreadDialog
          artifact={artifact}
          thread={thread}
          onClose={() => {
            setSending(false);
          }}
          onRefresh={() => reloadThread(thread.id)}
          onSent={() => {
            setSending(false);
            setSent(true);
            void refresh();
          }}
        />
      )}
    </li>
  );
}

/**
 * Displays versioned feedback and allows the current reader to participate.
 * @param props - Artifact, new-thread selection and preview callbacks.
 * @returns The comments panel.
 */
export function ArtifactCommentsPanel({
  artifact,
  selection,
  onClear,
  onLocate,
}: {
  artifact: Artifact;
  selection: ArtifactAnchor;
  onClear: () => void;
  onLocate: (anchor: ArtifactAnchor) => void;
}) {
  const client = useQueryClient();
  const me = useQuery(meQuery());
  const path = artifactCommentsPath(artifact.id);
  const queryKey = ['artifact-comments', artifact.id] as const;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => apiJson('GET', path, ArtifactCommentsSchema, undefined, signal),
    retry: false,
  });
  const refresh = () => client.invalidateQueries({ queryKey });

  async function reloadThread(id: string) {
    const { data } = await query.refetch({ throwOnError: true });
    const latest = data?.threads.find((thread) => thread.id === id);
    if (latest === undefined) throw new Error('Comment thread not found.');
    return latest;
  }

  return (
    <section aria-label="Artifact comments" className="grid min-w-0 content-start gap-3">
      <h3 className="text-ui font-semibold">Comments</h3>
      {query.isPending ? (
        <Loading label="Loading comments" />
      ) : query.isLoadingError ? (
        <div className="text-secondary">
          <p role="alert">{errorMessage(query.error)}</p>
          <Button touchTarget onClick={() => void query.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          {query.data.newerArtifactId && (
            <p className="rounded-control bg-surface px-2.5 py-2 text-secondary text-ink-2">
              Threads are on an earlier version.{' '}
              <Link
                to="/artifact-catalog"
                search={{ sessionId: artifact.sessionId, artifactId: query.data.newerArtifactId }}
                className="inline-flex items-center text-ink underline mobile:min-h-10"
              >
                View newest version
              </Link>
            </p>
          )}
          {query.data.threads.length === 0 ? (
            <p className="text-secondary text-ink-3">No comments yet.</p>
          ) : (
            <ul aria-label="Comment threads" className="grid gap-2">
              {query.data.threads.map((thread) => (
                <Thread
                  key={thread.id}
                  artifact={artifact}
                  thread={thread}
                  viewer={me.data?.id}
                  canModerate={query.data.canModerate}
                  canSend={query.data.canSend}
                  onLocate={onLocate}
                  refresh={refresh}
                  reloadThread={reloadThread}
                />
              ))}
            </ul>
          )}
          <div className="grid gap-2 border-t border-line pt-2">
            <div className="flex flex-wrap items-center justify-between gap-1 text-meta text-ink-3">
              <span>{artifactAnchorLabel(selection)}</span>
              {selection.kind !== 'artifact' && (
                <Button size="xs" touchTarget onClick={onClear}>
                  Use whole artifact
                </Button>
              )}
            </div>
            <CommentForm
              label="Add a comment"
              submitLabel="Post comment"
              onSubmit={async (body) => {
                await apiVoid('POST', path, { anchor: selection, body });
                onClear();
                await refresh();
              }}
            />
          </div>
        </>
      )}
    </section>
  );
}
