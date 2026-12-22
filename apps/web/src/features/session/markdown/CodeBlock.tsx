import { CopyButton } from '../../../ui/CopyButton';
import { cx } from '../../../ui/cx';
import { HighlightedCode } from '../code/HighlightedCode';
import { codeLanguage } from '../code/languages';

/** Props of {@link CodeBlock}. */
export interface CodeBlockProps {
  /** The code. */
  text: string;
  /** Language as written after the fence; empty for none. */
  info: string;
  /** Panel size (review comments): smaller box and padding. */
  compact?: boolean;
}

/**
 * A code block: syntax colours when its grammar is known, a line that
 * scrolls sideways instead of wrapping, and a button that copies it.
 *
 * @param props - Code, language and size.
 * @returns The block.
 */
export function CodeBlock({ text, info, compact = false }: CodeBlockProps) {
  const language = codeLanguage(info);
  return (
    <div className="relative max-w-full min-w-0">
      <pre
        aria-label={language === null ? 'Code' : `Code, ${language}`}
        className={cx(
          'mono m-0 max-w-full overflow-x-auto border border-line text-code whitespace-pre text-ink',
          compact ? 'rounded-control bg-panel/60 px-3 py-2' : 'rounded-card bg-surface px-4 py-3',
        )}
      >
        <HighlightedCode text={text} language={language} />
      </pre>
      {/* The button is in the flow of nothing: it sits over the block's corner. */}
      <span className={cx('absolute', compact ? 'top-1 right-1' : 'top-1.5 right-1.5')}>
        <CopyButton
          text={text}
          label="Copy code"
          failure="Could not copy the code"
          // Opaque, so a long line scrolling under it stays readable around it.
          className="bg-surface-2! mobile:size-10"
        />
      </span>
    </div>
  );
}
