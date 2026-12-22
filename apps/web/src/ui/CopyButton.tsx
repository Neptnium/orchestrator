import { useEffect, useState } from 'react';
import { IconButton, type IconButtonSize } from './IconButton';

/** How long the check mark (or the failure label) stays. */
const COPY_FEEDBACK_MS = 1500;

/** Props of {@link CopyButton}. */
export interface CopyButtonProps {
  /** Text put on the clipboard. */
  text: string;
  /** Accessible name: "Copy message", "Copy code". */
  label: string;
  /** Announcement when the clipboard refuses: "Could not copy the code". */
  failure: string;
  /** Box size; 28 by default. */
  size?: IconButtonSize;
  /** Extra classes of the button. */
  className?: string;
}

/**
 * Copies a text to the clipboard, with a check mark (or a failure label)
 * for a moment and a polite announcement.
 *
 * @param props - The text and its labels.
 * @returns The button and its live region.
 */
export function CopyButton({ text, label, failure, size = 28, className }: CopyButtonProps) {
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
        label={result === 'failed' ? 'Copy failed' : label}
        size={size}
        iconSize={14}
        muted
        className={className}
        onClick={copy}
      />
      <span role="status" className="sr-only">
        {result === 'copied' ? 'Copied' : result === 'failed' ? failure : ''}
      </span>
    </>
  );
}
