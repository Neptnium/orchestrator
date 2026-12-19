import { EditQueuedPromptRequestSchema, MAX_PROMPT_LENGTH } from '@app/protocol';
import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Button } from '../../../ui/Button';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Textarea } from '../../../ui/Textarea';
import type { QueueChange, QueueEntry } from './queue';

/**
 * Shortens a prompt for control names.
 * @param text - The queued prompt.
 * @returns The first line, shortened when necessary.
 */
function excerpt(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** Props of {@link QueueStrip}. */
export interface QueueStripProps {
  /** Prompts waiting for a turn, in the order they will run. */
  entries: readonly QueueEntry[];
  /** Command ids whose cancellation is on its way. */
  cancelling: ReadonlySet<string>;
  /** Cancels a queued prompt. */
  onCancel: (commandId: string) => void;
  /** Whether prompts can still be cancelled. */
  canCancel?: boolean;
  /** The session accepts input and its runner can manage the queue. */
  canManage?: boolean;
  /** An edit or reorder is waiting for its event. */
  updating?: boolean;
  /** Viewer whose prompts can be edited. */
  viewerId?: string | undefined;
  /** Makes an edit or reorder. */
  onChange?: (change: QueueChange) => void;
}

/**
 * Draws the queue dock above the composer. Only acknowledged rows can be changed.
 * @param props - Queue entries, permissions, and change handlers.
 * @returns The queue strip, or nothing when the queue is empty.
 */
export function QueueStrip({
  entries,
  cancelling,
  onCancel,
  canCancel = true,
  canManage = false,
  updating = false,
  viewerId,
  onChange,
}: QueueStripProps) {
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const [drag, setDrag] = useState<{ id: string; over: string | undefined } | null>(null);
  const keyboardRow = useRef<HTMLLIElement | null>(null);
  useLayoutEffect(() => {
    const row = keyboardRow.current;
    if (row === null) return;
    if (row.isConnected && document.activeElement === document.body) row.focus();
    if (!updating || document.activeElement !== row) keyboardRow.current = null;
  }, [entries, updating]);
  if (entries.length === 0) return null;
  const count = entries.length;
  const queued = entries.filter((entry) => entry.state === 'queued');
  const hasCancellation = queued.some((entry) => cancelling.has(entry.commandId));
  const validEdit = EditQueuedPromptRequestSchema.safeParse({ text: edit?.text });

  const move = (id: string, targetId: string | undefined) => {
    if (!canManage || updating || id === targetId) return;
    const order = queued.map((entry) => entry.commandId);
    const from = order.indexOf(id);
    const to = targetId === undefined ? -1 : order.indexOf(targetId);
    if (from === -1 || to === -1 || hasCancellation) return;
    order.splice(from, 1);
    order.splice(to, 0, id);
    onChange?.({ kind: 'reorder', promptCommandIds: order });
  };

  const pointerTarget = (event: PointerEvent<HTMLButtonElement>) => {
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest('li[data-prompt]');
    return row?.parentElement === event.currentTarget.closest('ol')
      ? (row.getAttribute('data-prompt') ?? undefined)
      : undefined;
  };

  return (
    <section
      aria-label={count === 1 ? '1 queued message' : `${count} queued messages`}
      className="mx-3.5 rounded-t-card border border-b-0 border-line bg-surface mobile:mx-3"
    >
      <ol className="m-0 flex max-h-[25dvh] list-none flex-col overflow-y-auto overscroll-contain p-0 mobile:max-h-[calc(var(--session-viewport-height,100dvh)*0.25)]">
        {entries.map((entry, index) => {
          const busy = cancelling.has(entry.commandId);
          const sending = entry.state === 'sent';
          const files = entry.attachments.length;
          const name = excerpt(entry.text);
          const editable =
            canManage && !sending && viewerId !== undefined && viewerId === entry.authorId;
          const editing = editable && edit?.id === entry.commandId;
          const movable = canManage && !sending && queued.length > 1;
          const moveDisabled = updating || hasCancellation || editing;
          const finishEdit = (control: HTMLElement, save: boolean) => {
            if (save && (!validEdit.success || updating || busy)) return;
            control.closest('li')?.focus();
            setEdit(null);
            if (save && validEdit.success && validEdit.data.text !== entry.text) {
              onChange?.({ kind: 'edit', commandId: entry.commandId, text: validEdit.data.text });
            }
          };
          return (
            <li
              key={entry.commandId}
              tabIndex={movable ? 0 : editable ? -1 : undefined}
              data-prompt={sending ? undefined : entry.commandId}
              aria-keyshortcuts={movable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
              onKeyDown={(event) => {
                if (
                  !movable ||
                  moveDisabled ||
                  !event.altKey ||
                  event.target !== event.currentTarget
                )
                  return;
                const offset = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
                if (offset === 0) return;
                event.preventDefault();
                const targetId = queued[index + offset]?.commandId;
                if (targetId === undefined) return;
                keyboardRow.current = event.currentTarget;
                move(entry.commandId, targetId);
              }}
              className={cx(
                'flex min-h-11 shrink-0 items-center gap-1 py-1 pr-1.5 pl-3.5 focus-visible:outline-offset-[-2px]',
                index > 0 && 'border-t border-line',
                drag?.over === entry.commandId && drag.id !== entry.commandId && 'bg-surface-2',
              )}
            >
              {editing ? (
                <div className="flex min-w-0 flex-1 flex-col gap-1 py-1">
                  <Textarea
                    autoFocus
                    label="Edit queued message"
                    hideLabel
                    rows={2}
                    maxLength={MAX_PROMPT_LENGTH}
                    value={edit.text}
                    onChange={(event) => {
                      setEdit({ id: entry.commandId, text: event.target.value });
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                        finishEdit(event.currentTarget, event.key === 'Enter');
                      }
                    }}
                  />
                  {files > 0 && (
                    <span
                      className="clip text-secondary text-ink-3"
                      title={entry.attachments.map(({ name }) => name).join(', ')}
                    >
                      {entry.attachments.map(({ name }) => name).join(', ')}
                    </span>
                  )}
                  <div className="flex justify-end gap-1">
                    <Button
                      touchTarget
                      onClick={(event) => {
                        finishEdit(event.currentTarget, false);
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="primary"
                      touchTarget
                      disabled={!validEdit.success || updating || busy}
                      onClick={(event) => {
                        finishEdit(event.currentTarget, true);
                      }}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <span className="clip min-w-0 flex-1 text-secondary text-ink" title={entry.text}>
                    {entry.text}
                  </span>
                  {files > 0 && (
                    <span className="inline-flex flex-none items-center gap-1 px-1 text-secondary text-ink-3">
                      <Icon name="file" size={12} />
                      <span className="num">{files}</span>
                      <span className="v2-sr-only">{files === 1 ? 'file' : 'files'}</span>
                    </span>
                  )}
                  {(busy || sending) && (
                    <span className="flex-none text-secondary text-ink-3">
                      {busy ? 'Cancelling…' : 'Sending…'}
                    </span>
                  )}
                  {editable && (
                    <Button
                      touchTarget
                      className="h-7 px-2 text-secondary"
                      aria-label={`Edit queued message: ${name}`}
                      disabled={busy || updating}
                      onClick={() => {
                        setEdit({ id: entry.commandId, text: entry.text });
                      }}
                    >
                      Edit
                    </Button>
                  )}
                  <IconButton
                    icon="trash"
                    size={28}
                    iconSize={14}
                    muted
                    label={`Cancel queued message: ${name}`}
                    title={
                      sending
                        ? 'It can be cancelled once the agent has queued it'
                        : 'Remove from the queue'
                    }
                    disabled={busy || sending || !canCancel || updating}
                    onClick={() => {
                      onCancel(entry.commandId);
                    }}
                    className="mobile:size-10"
                  />
                  {movable && (
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={`Move queued message: ${name}`}
                      title="Drag to reorder or use Alt+Up and Alt+Down on the row"
                      disabled={moveDisabled}
                      className="hov inline-flex size-7 shrink-0 touch-none cursor-grab items-center justify-center rounded-control text-ink-3 active:cursor-grabbing disabled:cursor-default disabled:text-ink-4 mobile:size-10"
                      onPointerDown={(event) => {
                        if (event.button !== 0 || !event.isPrimary) return;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        setDrag({ id: entry.commandId, over: entry.commandId });
                      }}
                      onPointerMove={(event) => {
                        if (drag?.id === entry.commandId)
                          setDrag({ ...drag, over: pointerTarget(event) });
                      }}
                      onPointerUp={(event) => {
                        if (drag?.id === entry.commandId) move(drag.id, pointerTarget(event));
                        setDrag(null);
                      }}
                      onLostPointerCapture={() => {
                        setDrag(null);
                      }}
                    >
                      <span aria-hidden="true" className="flex -space-x-1.5">
                        <Icon name="more-vertical" size={14} />
                        <Icon name="more-vertical" size={14} />
                      </span>
                    </button>
                  )}
                </>
              )}
              {!busy && !sending && <span className="v2-sr-only">Queued</span>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
