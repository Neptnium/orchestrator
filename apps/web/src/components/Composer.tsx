import { MAX_PROMPT_LENGTH, PromptRequestSchema, type SessionStatus } from '@app/protocol';
import { useMutation } from '@tanstack/react-query';
import { useState, type SubmitEvent, type KeyboardEvent } from 'react';
import { cancelTurn, sendPrompt } from '../lib/api';
import { errorMessage } from '../lib/http';
import { canSendPrompt, isTurnRunning } from '../lib/status';
import { Button } from './Button';
import { INPUT_CLASSES } from './TextField';

/** Props of {@link Composer}. */
export interface ComposerProps {
  /** Session the prompts go to. */
  sessionId: string;
  /** Current session status: decides what is enabled. */
  status: SessionStatus;
  /** Called with the queued command id and text after a prompt is accepted. */
  onSent: (commandId: string, text: string) => void;
}

/**
 * Placeholder of the prompt box, which also explains why it is disabled.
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
      return 'Queue a follow-up message…';
    case 'ready':
      return 'Message the agent…';
  }
}

/**
 * Tells whether the device is primarily touch, where Enter inserts a newline
 * and the Send button sends.
 *
 * @returns True on coarse pointers.
 */
function isTouchDevice(): boolean {
  return window.matchMedia('(pointer: coarse)').matches;
}

/**
 * Sticky prompt box: Enter sends, Shift+Enter inserts a newline (on touch
 * devices Enter inserts a newline and the button sends). Shows a Cancel
 * (turn) button while a turn runs.
 *
 * @param props - Session id, status and sent callback.
 * @returns The composer.
 */
export function Composer({ sessionId, status, onSent }: ComposerProps) {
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
  const parsed = PromptRequestSchema.safeParse({ text });
  const canSubmit = enabled && parsed.success && !send.isPending;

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
    <form
      onSubmit={onSubmit}
      className="sticky bottom-0 border-t border-zinc-200 bg-white/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/95"
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        {error !== null && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {errorMessage(error)}
          </p>
        )}
        <div className="flex items-end gap-2">
          <label htmlFor="composer-input" className="sr-only">
            Message
          </label>
          <textarea
            id="composer-input"
            rows={1}
            maxLength={MAX_PROMPT_LENGTH}
            className={`${INPUT_CLASSES} max-h-40 min-h-10 min-w-0 flex-1 resize-none field-sizing-content`}
            placeholder={placeholderFor(status)}
            disabled={!enabled}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
            }}
            onKeyDown={onKeyDown}
          />
          {isTurnRunning(status) && (
            <Button
              variant="secondary"
              aria-label="Cancel turn"
              disabled={cancel.isPending}
              onClick={() => {
                cancel.mutate();
              }}
            >
              {cancel.isPending ? 'Cancelling…' : 'Cancel'}
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={!canSubmit}>
            {send.isPending ? 'Sending…' : 'Send'}
          </Button>
        </div>
      </div>
    </form>
  );
}
