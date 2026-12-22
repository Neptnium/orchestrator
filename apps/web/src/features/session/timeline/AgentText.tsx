import type { ReactNode } from 'react';
import { Markdown } from '../markdown/Markdown';

/** Props of {@link AgentText}. */
export interface AgentTextProps {
  /** Markdown message, possibly still streaming. */
  text: string;
  /** Inline content before the first paragraph, or on its own before other blocks. */
  lead?: ReactNode;
}

/**
 * Renders Markdown chat content: a message of an agent or a user, a
 * workspace file, instructions. The `chat` profile of the shared renderer
 * (`../markdown`): no image and nothing else remote is ever loaded, since a
 * prompt-injected agent could put a secret in the address. The current
 * conversation can supply a file opener for path-like inline code.
 *
 * @param props - The message and what leads its first paragraph.
 * @returns The rendered chat blocks.
 */
export function AgentText({ text, lead }: AgentTextProps) {
  return <Markdown text={text} lead={lead} />;
}
