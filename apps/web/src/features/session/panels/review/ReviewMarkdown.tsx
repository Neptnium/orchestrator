import { Markdown } from '../../markdown/Markdown';

/** Props of {@link ReviewMarkdown}. */
export interface ReviewMarkdownProps {
  /** Markdown text (a review summary or a comment body). */
  text: string;
  /** Extra classes (colour, line clamp). */
  className?: string;
}

/**
 * Markdown of a review at panel size: the shared renderer (`../../markdown`)
 * in its `chat` profile, since a reviewer agent or a user of the application
 * wrote the text, with the `compact` type scale (13/18 text, code blocks in
 * mono that scroll sideways).
 *
 * @param props - Text and classes.
 * @returns The blocks.
 */
export function ReviewMarkdown({ text, className }: ReviewMarkdownProps) {
  return <Markdown text={text} layout="compact" className={className} />;
}
