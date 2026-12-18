import { PersonAvatar } from './PromptPerson';
import { useEffect, useState } from 'react';
import { IconButton } from '../../../ui/IconButton';
import { AgentText } from './AgentText';

/** How long the copy button shows its result, in milliseconds. */
const COPY_FEEDBACK_MS = 1500;

/**
 * Copies a text to the clipboard, with a check mark (or a failure label)
 * for a moment and a polite announcement.
 *
 * @param props - The text.
 * @returns The button and its live region.
 */
function CopyButton({ text }: { text: string }) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => {
      setResult(null);
    }, COPY_FEEDBACK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [result]);
  const copy = (): void => {
    // `navigator.clipboard` is missing on insecure origins: that throws inside the promise.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => {
          setResult('copied');
        },
        () => {
          setResult('failed');
        },
      );
  };
  return (
    <>
      <IconButton
        icon={result === 'copied' ? 'check' : 'copy'}
        label={result === 'failed' ? 'Copy failed' : 'Copy message'}
        size={28}
        iconSize={14}
        muted
        onClick={copy}
      />
      <span role="status" className="sr-only">
        {result === 'copied' ? 'Copied' : result === 'failed' ? 'Could not copy the message' : ''}
      </span>
    </>
  );
}

/**
 * The user's prompt (SPEC.md "User message"): right-aligned surface-2
 * bubble, with a copy button under it on hover or keyboard focus (desktop).
 * Rewind and fork are not offered: the API has neither.
 *
 * @param props - The text.
 * @returns The bubble.
 */
export function UserBubble({ text, sender }: { text: string; sender?: string }) {
  return (
    <div className="group flex flex-col items-end gap-1">
      {sender !== undefined && (
        <div className="flex max-w-full items-center gap-1.5 text-meta text-ink-3">
          <PersonAvatar name={sender} small />
          <span className="truncate" title={sender}>
            {sender}
          </span>
        </div>
      )}
      <div className="min-w-0 max-w-[80%] rounded-panel bg-surface-2 px-4 py-2.5 text-chat text-ink mobile:max-w-[88%]">
        {sender === undefined && <span className="sr-only">You: </span>}
        <AgentText text={text} />
      </div>
      <div className="flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none mobile:hidden">
        <CopyButton text={text} />
      </div>
    </div>
  );
}
