import {
  MEMORY_KINDS,
  MemoryTextSchema,
  type MemoryEntry,
  type MemoryEntryPatch,
  type MemoryKind,
} from '@app/protocol';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { errorMessage } from '../../lib/http';
import { formatRelativeTime } from '../../lib/format';
import { Button } from '../../ui/Button';
import { Pill } from '../../ui/Pill';
import { Textarea } from '../../ui/Textarea';
import { ConfirmDialog } from '../project-settings/ConfirmDialog';
import { FieldMessage } from '../project-settings/layout';
import { deleteMemoryEntry, updateMemoryEntry } from './api';
import { MEMORY_KIND_LABELS } from './labels';
import { MEMORY_QUERY_KEY } from './queries';
import { SelectField } from './SelectField';

/** Props of {@link MemoryEntryRow}. */
export interface MemoryEntryRowProps {
  /** The entry. */
  entry: MemoryEntry;
  /** Whether to name the entry's project (the cross-project list). */
  showProject: boolean;
  /** Whether the caller may change entries; read-only otherwise. */
  canManage: boolean;
  /** Clock for relative times. */
  now?: number;
}

/**
 * Who wrote an entry, in words.
 *
 * @param entry - The entry.
 * @returns "Agent in <session>", "Agent", or the person's name.
 */
function authorText(entry: MemoryEntry): string {
  if (entry.author.kind === 'agent') {
    return entry.author.sessionName === null ? 'Agent' : `Agent in ${entry.author.sessionName}`;
  }
  return entry.author.name ?? 'Deleted account';
}

/**
 * One memory entry in the shared list: kind and state, the text, who wrote
 * it and when a session last used it, and its actions.
 *
 * @param props - Entry, display options and permissions.
 * @returns The row.
 */
export function MemoryEntryRow({ entry, showProject, canManage, now }: MemoryEntryRowProps) {
  const client = useQueryClient();
  const headingId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ text: entry.text, kind: entry.kind });
  const [confirming, setConfirming] = useState(false);
  const refresh = () => client.invalidateQueries({ queryKey: MEMORY_QUERY_KEY });
  const update = useMutation({
    mutationFn: (patch: MemoryEntryPatch) => updateMemoryEntry(entry, patch),
    onSuccess: async () => {
      setEditing(false);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteMemoryEntry(entry),
    onSuccess: async () => {
      setConfirming(false);
      await refresh();
    },
  });
  const proposed = entry.status === 'proposed';
  const archived = entry.status === 'archived';
  const busy = update.isPending || remove.isPending;
  const valid = MemoryTextSchema.safeParse(draft.text);
  const meta = [
    ...(showProject ? [entry.projectName] : []),
    authorText(entry),
    `Added ${formatRelativeTime(entry.createdAt, now)}`,
    entry.lastUsedAt === null ? 'Never used' : `Used ${formatRelativeTime(entry.lastUsedAt, now)}`,
  ];
  return (
    <li
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col gap-2 border-b border-line py-2.5 last:border-b-0"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span id={headingId} className="text-secondary font-medium text-ink">
          {MEMORY_KIND_LABELS[entry.kind]}
        </span>
        {entry.pinned && <Pill>Pinned</Pill>}
        {proposed && <Pill className="text-warning">Proposed</Pill>}
        {archived && <Pill>Archived</Pill>}
      </div>
      {editing ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid.success) update.mutate({ text: draft.text, kind: draft.kind });
          }}
        >
          <Textarea
            label="Text"
            value={draft.text}
            rows={4}
            disabled={busy}
            onChange={(event) => {
              setDraft({ ...draft, text: event.currentTarget.value });
            }}
          />
          {!valid.success && <FieldMessage>{valid.error.issues[0]?.message}</FieldMessage>}
          <SelectField
            label="Kind"
            value={draft.kind}
            onChange={(kind) => {
              setDraft({ ...draft, kind: kind as MemoryKind });
            }}
          >
            {MEMORY_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {MEMORY_KIND_LABELS[kind]}
              </option>
            ))}
          </SelectField>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              touchTarget
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setDraft({ text: entry.text, kind: entry.kind });
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              touchTarget
              disabled={busy || !valid.success}
            >
              {update.isPending ? 'Saving' : 'Save'}
            </Button>
          </div>
        </form>
      ) : (
        <p className="m-0 whitespace-pre-wrap text-ui text-ink [overflow-wrap:anywhere]">
          {entry.text}
        </p>
      )}
      <p className="m-0 text-meta text-ink-3 [overflow-wrap:anywhere]">{meta.join(' · ')}</p>
      {canManage && !editing && (
        <div className="-ml-2 flex flex-wrap items-center gap-1">
          {proposed && (
            <Button
              variant="secondary"
              size="xs"
              touchTarget
              disabled={busy}
              onClick={() => {
                update.mutate({ status: 'active' });
              }}
            >
              Accept
            </Button>
          )}
          {!archived && (
            <Button
              size="xs"
              touchTarget
              icon="pin"
              disabled={busy}
              aria-pressed={entry.pinned}
              onClick={() => {
                update.mutate({ pinned: !entry.pinned });
              }}
            >
              {entry.pinned ? 'Unpin' : 'Pin'}
            </Button>
          )}
          <Button
            size="xs"
            touchTarget
            disabled={busy}
            onClick={() => {
              setDraft({ text: entry.text, kind: entry.kind });
              setEditing(true);
            }}
          >
            Edit
          </Button>
          {!proposed && (
            <Button
              size="xs"
              touchTarget
              disabled={busy}
              onClick={() => {
                update.mutate({ status: archived ? 'active' : 'archived' });
              }}
            >
              {archived ? 'Restore' : 'Archive'}
            </Button>
          )}
          <Button
            size="xs"
            touchTarget
            icon="trash"
            disabled={busy}
            onClick={() => {
              setConfirming(true);
            }}
          >
            {proposed ? 'Reject' : 'Delete'}
          </Button>
        </div>
      )}
      {update.isError && <FieldMessage>{errorMessage(update.error)}</FieldMessage>}
      <ConfirmDialog
        open={confirming}
        title={proposed ? 'Reject this proposal?' : 'Delete this entry?'}
        description={
          proposed
            ? 'The proposal is deleted and no session gets it.'
            : 'The entry is deleted for good. Archive it instead to keep it out of sessions.'
        }
        confirmLabel={proposed ? 'Reject' : 'Delete'}
        pendingLabel={proposed ? 'Rejecting' : 'Deleting'}
        destructive
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => {
          remove.mutate();
        }}
        onClose={() => {
          setConfirming(false);
          remove.reset();
        }}
      />
    </li>
  );
}
