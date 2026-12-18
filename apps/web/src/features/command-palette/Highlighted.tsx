import type { MatchSpan } from './search';

/** Props of {@link Highlighted}. */
export interface HighlightedProps {
  /** The text. */
  text: string;
  /** Spans to draw brighter, sorted and disjoint. */
  spans: readonly MatchSpan[];
}

/**
 * Text with what the query matched drawn heavier and brighter.
 *
 * Adapted from agent-orchestrator's `Highlighted` (CommandPalette.tsx),
 * Apache License 2.0, https://github.com/OrchestratorInc/agent-orchestrator.
 *
 * @param props - The text and the matched spans.
 * @returns The text in runs.
 */
export function Highlighted({ text, spans }: HighlightedProps) {
  const parts: { text: string; hit: boolean }[] = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    if (start < cursor || end > text.length || start >= end) continue;
    if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return (
    <>
      {parts.map((part, index) =>
        part.hit ? (
          <mark key={index} className="bg-transparent font-semibold text-ink">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}
