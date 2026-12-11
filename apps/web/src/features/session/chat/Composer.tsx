import { MAX_PROMPT_LENGTH, PromptRequestSchema, type SessionStatus } from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useState, type KeyboardEvent, type ReactNode, type SubmitEvent } from 'react';
import { errorMessage } from '../../../lib/http';
import { canSendPrompt, isTurnRunning } from '../../../lib/status';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { Spinner } from '../../../ui/Spinner';
import { Textarea } from '../../../ui/Textarea';
import { cancelTurn, sendPrompt } from '../api';

/** Props of {@link Composer}. */
export interface ComposerProps {
  /** Session the prompts go to. */
  sessionId: string;
  /** Current session status: decides what is enabled. */
  status: SessionStatus;
  /** Called with the queued command id and text after a prompt is accepted. */
  onSent: (commandId: string, text: string) => void;
  /**
   * Slot at the left of the bottom bar, after the working spinner (the model
   * pill and the `+` add-context button arrive in a later change).
   */
  leading?: ReactNode;
  /** Slot before the round button (the approval menu arrives in a later change). */
  trailing?: ReactNode;
}

/**
 * Placeholder of the message box, which also explains why it is disabled.
 *
 * @param status - Session status.
 * @returns The placeholder.
 */
function placeholderFor(status: SessionStatus): string {
  switch (status) {
    case 'provisioning':
      return 'The sandbox is starting…';
    case 'stopping':
      return 'The session is stopping…';
    case 'stopped':
    case 'crashed':
    case 'failed':
      return 'This session has ended.';
    case 'running':
    case 'waiting_permission':
      return 'Next message you send will be queued';
    case 'ready':
      return 'Message the agent';
  }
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

/** Classes of the 34px round button (send or stop). */
const ROUND_BUTTON_CLASSES =
  'inline-flex size-[34px] flex-none items-center justify-center rounded-full border-0 mobile:size-10';

/**
 * The V2 composer (SPEC.md "Composer"): a 15/24 message box over a bottom bar
 * with the working spinner, the slots of later controls and the round 34px
 * button. Enter sends, Shift+Enter adds a line (on touch devices Enter adds a
 * line). While a turn runs, a message is queued; with an empty box the round
 * button becomes Stop, which cancels the turn.
 *
 * @param props - Session id, status, sent callback and slots.
 * @returns The composer form.
 */
export function Composer({ sessionId, status, onSent, leading, trailing }: ComposerProps) {
  const [text, setText] = useState('');
  const send = useMutation({
    mutationFn: (prompt: string) => sendPrompt(sessionId, prompt),
    onSuccess: ({ commandId }, prompt) => {
      setText('');
      onSent(commandId, prompt);
    },
  });
  const cancel = useMutation({ mutationFn: () => cancelTurn(sessionId) });
  const enabled = canSendPrompt(status);
  const running = isTurnRunning(status);
  const parsed = PromptRequestSchema.safeParse({ text });
  const canSubmit = enabled && parsed.success && !send.isPending;
  const showStop = running && text.trim() === '';

  const submit = () => {
    if (canSubmit) send.mutate(parsed.data.text);
  };
  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    if (isTouchDevice()) return;
    event.preventDefault();
    submit();
  };
  const error = send.error ?? cancel.error;

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2">
      {error !== null && (
        <p role="alert" className="m-0 px-1 text-secondary text-red">
          {errorMessage(error)}
        </p>
      )}
      <div className="flex flex-col gap-1.5 rounded-composer border border-white/[0.08] bg-surface pt-3.5 pr-3.5 pb-2.5 pl-[18px] shadow-composer">
        <Textarea
          label="Message"
          variant="bare"
          rows={2}
          maxLength={MAX_PROMPT_LENGTH}
          placeholder={placeholderFor(status)}
          disabled={!enabled}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
          }}
          onKeyDown={onKeyDown}
          className="[&_textarea]:max-h-[40dvh] [&_textarea]:field-sizing-content"
        />
        <div className="flex items-center gap-1.5">
          {running && <Spinner size={16} label="Agent working" />}
          {leading}
          <span className="flex-1" />
          {trailing}
          {showStop ? (
            <button
              type="button"
              aria-label="Stop turn"
              title="Stop the agent's current turn"
              disabled={cancel.isPending}
              onClick={() => {
                cancel.mutate();
              }}
              className={cx(ROUND_BUTTON_CLASSES, 'bg-ink text-on-light disabled:bg-control-off')}
            >
              <span aria-hidden="true" className="size-2.5 rounded-[3px] bg-current" />
            </button>
          ) : (
            <button
              type="submit"
              aria-label={running ? 'Queue message' : 'Send'}
              disabled={!canSubmit}
              className={cx(
                ROUND_BUTTON_CLASSES,
                'bg-ink text-on-light disabled:bg-control-off disabled:text-ink-3',
              )}
            >
              {send.isPending ? (
                <Spinner size={16} tone="idle" label="Sending" />
              ) : (
                <Icon name="arrow-up" />
              )}
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
