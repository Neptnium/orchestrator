import { MAX_PROMPT_LENGTH } from '@app/protocol';
import {
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type SubmitEvent,
} from 'react';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { Spinner } from '../../../ui/Spinner';
import { Textarea } from '../../../ui/Textarea';
import { ATTACHMENT_LIMITS_TEXT } from './attachments';
import { PICKER_ANCHOR_ATTRIBUTE } from './ModelPicker';

/** What the round button does. */
export type ComposerAction = 'send' | 'queue' | 'stop';

/** Props of {@link Composer}. */
export interface ComposerProps {
  /** Persistent announcement region for the composer's status changes. */
  statusRegion?: ReactNode;
  /** Message text. */
  text: string;
  /** Called with the new text. */
  onTextChange: (text: string) => void;
  /** Placeholder, which also says why the box is disabled. */
  placeholder: string;
  /** Disables the message box and attachments. */
  disabled?: boolean;
  /** Keeps the draft readable while another session writer holds the composer. */
  readOnly?: boolean;
  /** A turn runs: shows the working spinner. */
  working?: boolean;
  /** What the round button does: send, queue (send while a turn runs) or stop the turn. */
  action: ComposerAction;
  /** Whether the message can be sent now (send and queue). */
  canSubmit: boolean;
  /** Why it cannot, as the button's title (files still uploading). */
  submitHint?: string;
  /** A send or a stop is on its way: the button shows a spinner and is disabled. */
  busy?: boolean;
  /** Sends (or queues) the message. */
  onSubmit: () => void;
  /** Stops the running turn. */
  onStop: () => void;
  /** Adds files (picker, paste, drop); attachments are off without it. */
  onFiles?: (files: File[]) => void;
  /** The model pill, after the spinner. */
  modelControl?: ReactNode;
  /** The approval menu, before the round button. */
  approvalControl?: ReactNode;
  /** The attachment chips, above the text. */
  attachments?: ReactNode;
  /** Background tasks, above the errors and queued messages. */
  backgroundTasks?: ReactNode;
  /** Attached above the frame (the queue strip). */
  above?: ReactNode;
  /** Project strip under the frame (folder icon and project name). */
  project?: string;
  /** Errors to show above the composer, one line each. */
  errors?: readonly string[];
  /** Hides the errors. */
  onDismissErrors?: () => void;
}

/**
 * Tells whether the device is primarily touch, where Enter inserts a newline
 * and the send button sends.
 *
 * @returns True on coarse pointers.
 */
function isTouchDevice(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

/**
 * Tells whether a drag carries files.
 *
 * @param event - The drag event.
 * @returns True when files are dragged.
 */
function dragsFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer.types).includes('Files');
}

/** Classes of the 34px circle of the round button. */
const CIRCLE_CLASSES = 'inline-flex size-[34px] items-center justify-center rounded-full';

/**
 * The V2 composer (SPEC.md "Composer", V2Composer.html; V2MobileSession.html
 * on phones): the 15/24 message box (attachment chips above the text) over
 * the bottom bar: `+` (file picker), the working spinner, the model pill,
 * the approval menu and the round 34px button, which sends, queues while a
 * turn runs, or stops the turn when the box is empty. Optional queue strip
 * above and project strip under it. Enter sends, Shift+Enter adds a line
 * (Enter adds a line on touch screens). Files can also be pasted or dropped
 * on the frame.
 *
 * @remarks
 * Presentational: state and requests live in the caller (`SessionComposer`
 * for a session; the `/dev/composer` sheet draws each state).
 *
 * @param props - Text, state, handlers and slots.
 * @returns The composer form.
 */
export function Composer({
  statusRegion,
  text,
  onTextChange,
  placeholder,
  disabled = false,
  readOnly = false,
  working = false,
  action,
  canSubmit,
  submitHint,
  busy = false,
  onSubmit,
  onStop,
  onFiles,
  modelControl,
  approvalControl,
  attachments,
  backgroundTasks,
  above,
  project,
  errors = [],
  onDismissErrors,
}: ComposerProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const attach = disabled || readOnly ? undefined : onFiles;

  const submit = (): void => {
    if (canSubmit && !busy && action !== 'stop') onSubmit();
  };
  const onFormSubmit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    if (isTouchDevice()) return;
    event.preventDefault();
    submit();
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = Array.from(event.clipboardData.files);
    if (attach === undefined || files.length === 0) return;
    // Pasted images come without text: keep the text when there is some.
    if (event.clipboardData.getData('text/plain') === '') event.preventDefault();
    attach(files);
  };
  const dropHandlers =
    attach === undefined
      ? {}
      : {
          onDragOver: (event: DragEvent<HTMLDivElement>) => {
            if (!dragsFiles(event)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            setDragging(true);
          },
          onDragLeave: (event: DragEvent<HTMLDivElement>) => {
            const next = event.relatedTarget;
            if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDragging(false);
          },
          onDrop: (event: DragEvent<HTMLDivElement>) => {
            if (!dragsFiles(event)) return;
            event.preventDefault();
            setDragging(false);
            attach(Array.from(event.dataTransfer.files));
          },
        };

  return (
    <form onSubmit={onFormSubmit} className="flex flex-col mobile:min-h-0">
      {statusRegion}
      {/* On a short phone all three strips share the space above the draft and controls. */}
      <div className="contents mobile:flex mobile:min-h-0 mobile:flex-col">
        {backgroundTasks}
        {errors.length > 0 && (
          <div
            role="alert"
            className="mb-2 flex items-start gap-2 px-1 text-secondary wrap-anywhere text-red mobile:min-h-0 mobile:max-h-24 mobile:overflow-y-auto mobile:overscroll-contain"
          >
            <ul className="m-0 flex min-w-0 flex-1 list-none flex-col gap-0.5 p-0">
              {errors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
            {onDismissErrors !== undefined && (
              <IconButton
                icon="x"
                size={24}
                iconSize={13}
                muted
                label="Dismiss"
                onClick={onDismissErrors}
                className="-mt-0.5 mobile:size-9"
              />
            )}
          </div>
        )}
        {above}
      </div>
      <div className="flex flex-col mobile:shrink-0">
        <div
          {...dropHandlers}
          className={cx(
            'relative flex flex-col gap-2 rounded-composer border bg-surface pt-3.5 pr-3.5 pb-2.5 pl-[18px] shadow-composer mobile:pt-3 mobile:pr-2 mobile:pb-1.5 mobile:pl-4',
            dragging ? 'border-focus' : 'border-white/[0.08]',
          )}
        >
          {attachments}
          <Textarea
            label="Message"
            variant="bare"
            rows={2}
            maxLength={MAX_PROMPT_LENGTH}
            placeholder={placeholder}
            disabled={disabled}
            readOnly={readOnly}
            value={text}
            onChange={(event) => {
              onTextChange(event.target.value);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            // A 16px phone input prevents Safari from zooming on focus.
            className="[&_textarea]:max-h-[40dvh] [&_textarea]:min-h-12 [&_textarea]:field-sizing-content mobile:pr-2 mobile:[&_textarea]:max-h-[calc(var(--session-viewport-height,100dvh)*0.24)] mobile:[&_textarea]:text-base/6"
          />
          <div className="-ml-1.5 flex min-w-0 items-center gap-1.5 mobile:-ml-2.5 mobile:gap-1">
            {/* The model picker lines up with this cluster (V2Composer.html). */}
            <div
              {...{ [PICKER_ANCHOR_ATTRIBUTE]: '' }}
              className="flex min-w-0 items-center gap-1.5 mobile:gap-1"
            >
              {onFiles !== undefined && (
                <>
                  <button
                    type="button"
                    aria-label="Attach files"
                    title={`Attach files. ${ATTACHMENT_LIMITS_TEXT}`}
                    disabled={attach === undefined}
                    onClick={() => fileInputRef.current?.click()}
                    className="hov inline-flex size-8 flex-none items-center justify-center rounded-control border-0 bg-transparent p-0 text-ink-2 disabled:text-ink-4 mobile:size-11 mobile:rounded-[10px]"
                  >
                    <Icon name="plus" size={18} />
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    hidden
                    tabIndex={-1}
                    aria-hidden="true"
                    onChange={(event) => {
                      const files = Array.from(event.target.files ?? []);
                      // Reset, so picking the same file again fires a change.
                      event.target.value = '';
                      if (files.length > 0) attach?.(files);
                    }}
                  />
                </>
              )}
              {working && (
                <span className="inline-flex flex-none px-1 mobile:px-0.5">
                  <Spinner size={16} label="Agent working" />
                </span>
              )}
              {modelControl}
            </div>
            <span className="flex-1" />
            {approvalControl}
            {action === 'stop' ? (
              <button
                type="button"
                aria-label="Stop"
                title="Stop the agent's current turn"
                disabled={busy}
                onClick={onStop}
                className="group inline-flex size-[34px] flex-none items-center justify-center rounded-full border-0 bg-transparent p-0 mobile:size-11"
              >
                <span
                  className={cx(
                    CIRCLE_CLASSES,
                    'bg-ink text-on-light group-disabled:bg-control-off',
                  )}
                >
                  {busy ? (
                    <Spinner size={16} tone="idle" label="Stopping" />
                  ) : (
                    <span aria-hidden="true" className="size-2.5 rounded-[3px] bg-current" />
                  )}
                </span>
              </button>
            ) : (
              <button
                type="submit"
                aria-label={action === 'queue' ? 'Queue message' : 'Send'}
                title={canSubmit ? undefined : submitHint}
                disabled={!canSubmit || busy}
                className="group inline-flex size-[34px] flex-none items-center justify-center rounded-full border-0 bg-transparent p-0 mobile:size-11"
              >
                <span
                  className={cx(
                    CIRCLE_CLASSES,
                    'bg-ink text-on-light group-disabled:bg-control-off group-disabled:text-ink-3',
                  )}
                >
                  {busy ? (
                    <Spinner size={16} tone="idle" label="Sending" />
                  ) : (
                    <Icon name="arrow-up" strokeWidth={2} />
                  )}
                </span>
              </button>
            )}
          </div>
          {dragging && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-composer bg-surface/90 text-ui text-ink-2"
            >
              Drop files to attach them
            </div>
          )}
        </div>
        {project !== undefined && (
          <div
            // #191a1e: the strip fill of SPEC.md "Composer" project strip (not a token).
            className="mx-3.5 -mt-px flex items-center gap-2.5 rounded-b-panel border border-t-0 border-line bg-[#191a1e] px-3.5 py-2.5 text-ui text-ink-2"
          >
            <Icon name="folder" className="flex-none" />
            <span className="clip min-w-0">{project}</span>
          </div>
        )}
      </div>
    </form>
  );
}
