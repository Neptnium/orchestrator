import type { ReactNode } from 'react';
import { Chip } from '../../../ui/Chip';
import { parseAgentText } from './agent-text';
import { isFilePath } from './labels';

/** Props of {@link AgentText}. */
export interface AgentTextProps {
  /** Agent text, possibly still streaming. */
  text: string;
  /**
   * Inline content before the text of the first paragraph (a message's
   * author, as in "Orchestrator L'utilisateur a décidé…"); in a paragraph of
   * its own when the text starts with a code block.
   */
  lead?: ReactNode;
}

/**
 * Agent text of SPEC.md "Chat blocks": unboxed 15/24 ink paragraphs 12px
 * apart, inline code as code chips (file chips, with a file icon, when the
 * code names a file), fenced code in a surface code block.
 *
 * @param props - The text, and what leads its first paragraph.
 * @returns The blocks.
 */
export function AgentText({ text, lead }: AgentTextProps) {
  const blocks = parseAgentText(text);
  const leadsParagraph = blocks[0]?.kind === 'paragraph';
  return (
    <div className="flex min-w-0 flex-col gap-3 text-chat text-ink">
      {lead !== undefined && !leadsParagraph && <p className="m-0">{lead}</p>}
      {blocks.map((block, index) =>
        block.kind === 'code' ? (
          <pre
            key={index}
            aria-label={block.language === null ? 'Code' : `Code, ${block.language}`}
            className="mono m-0 overflow-x-auto rounded-card border border-line bg-surface px-4 py-3 text-code whitespace-pre text-ink"
          >
            {block.text}
          </pre>
        ) : (
          <p key={index} className="m-0 break-words whitespace-pre-wrap">
            {index === 0 && lead !== undefined && <>{lead} </>}
            {block.parts.map((part, partIndex) =>
              part.kind === 'code' ? (
                isFilePath(part.text) ? (
                  <Chip key={partIndex} variant="file" className="align-bottom">
                    {part.text}
                  </Chip>
                ) : (
                  <Chip key={partIndex} className="break-all whitespace-normal">
                    {part.text}
                  </Chip>
                )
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
