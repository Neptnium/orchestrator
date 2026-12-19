import { Chip } from '../../../../ui/Chip';
import { cx } from '../../../../ui/cx';
import { HighlightedCode } from '../../code/HighlightedCode';
import { codeLanguage } from '../../code/languages';
import { parseAgentText } from '../../timeline/agent-text';

/** Props of {@link ReviewMarkdown}. */
export interface ReviewMarkdownProps {
  /** Markdown text (a review summary or a comment body). */
  text: string;
  /** Extra classes (colour, line clamp). */
  className?: string;
}

/**
 * Markdown of a review at panel size: the chat's subset (paragraphs, inline
 * code as code chips, fenced code blocks; `timeline/agent-text.ts`) in 13/18
 * text, code blocks in 12.5/20 mono that scroll sideways.
 *
 * @param props - Text and classes.
 * @returns The blocks.
 */
export function ReviewMarkdown({ text, className }: ReviewMarkdownProps) {
  const blocks = parseAgentText(text);
  return (
    <div className={cx('flex min-w-0 flex-col gap-2 text-secondary', className)}>
      {blocks.map((block, index) =>
        block.kind === 'code' ? (
          <pre
            key={index}
            aria-label={block.language === null ? 'Code' : `Code, ${block.language}`}
            className="mono m-0 overflow-x-auto rounded-control border border-line bg-panel/60 px-3 py-2 text-code whitespace-pre text-ink"
          >
            <HighlightedCode
              text={block.text}
              language={codeLanguage(block.language ?? undefined)}
            />
          </pre>
        ) : (
          <p key={index} className="m-0 [overflow-wrap:anywhere] whitespace-pre-wrap">
            {block.parts.map((part, partIndex) =>
              part.kind === 'code' ? (
                <Chip key={partIndex} className="text-[12.5px]/[18px] break-all whitespace-normal">
                  {part.text}
                </Chip>
              ) : (
                part.text
              ),
            )}
          </p>
        ),
      )}
    </div>
  );
}
