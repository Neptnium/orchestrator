/** A run of an agent paragraph: plain text, or an inline code span. */
export type InlinePart = { kind: 'text'; text: string } | { kind: 'code'; text: string };

/** A block of agent text: a paragraph, or a fenced code block. */
export type AgentTextBlock =
  | { kind: 'paragraph'; parts: InlinePart[] }
  | { kind: 'code'; language: string | null; text: string };

/** Opening or closing line of a fenced code block (up to 3 spaces, then 3+ backticks). */
const FENCE = /^ {0,3}(`{3,})(.*)$/;

/** Inline code: a backtick span on one line. */
const INLINE_CODE = /`([^`\n]+)`/g;

/**
 * Splits a paragraph into text and inline code runs. A lone backtick stays text.
 *
 * @param text - Paragraph text.
 * @returns The runs, in order.
 */
export function parseInline(text: string): InlinePart[] {
  const parts: InlinePart[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_CODE)) {
    if (match.index > last) parts.push({ kind: 'text', text: text.slice(last, match.index) });
    parts.push({ kind: 'code', text: match[1] ?? '' });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts;
}

/**
 * Splits agent text into display blocks: paragraphs (separated by blank lines,
 * keeping their line breaks) with inline code chips, and fenced code blocks.
 *
 * @remarks
 * Deliberately small: no Markdown beyond code. A fence that is not closed yet
 * (text still streaming) runs to the end. Pure, so it is unit tested and the
 * view never injects HTML.
 *
 * @param text - Agent text, possibly partial.
 * @returns The blocks, in order; none for blank text.
 */
export function parseAgentText(text: string): AgentTextBlock[] {
  const blocks: AgentTextBlock[] = [];
  let paragraph: string[] = [];
  const flushParagraph = (): void => {
    const joined = paragraph.join('\n').trim();
    if (joined !== '') blocks.push({ kind: 'paragraph', parts: parseInline(joined) });
    paragraph = [];
  };

  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const open = FENCE.exec(line);
    if (open !== null) {
      flushParagraph();
      const fence = open[1] ?? '```';
      const language = (open[2] ?? '').trim();
      const code: string[] = [];
      index += 1;
      while (index < lines.length) {
        const inner = lines[index] ?? '';
        const close = FENCE.exec(inner);
        if (close !== null && (close[1] ?? '').length >= fence.length && close[2]?.trim() === '') {
          break;
        }
        code.push(inner);
        index += 1;
      }
      blocks.push({
        kind: 'code',
        language: language === '' ? null : language,
        text: code.join('\n'),
      });
      continue;
    }
    if (line.trim() === '') flushParagraph();
    else paragraph.push(line);
  }
  flushParagraph();
  return blocks;
}
