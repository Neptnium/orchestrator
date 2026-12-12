import { MAX_EVENT_TEXT_CHARS, type ToolFileLines } from '@app/protocol';
import { secrets } from '../secrets.js';
import { TRUNCATION_NOTE, sliceText } from '../session/event-bounds.js';

/**
 * Counts a textual replacement using the longest common line subsequence.
 * @param oldText - Previous text, or null for a creation.
 * @param newText - Replacement text.
 * @returns Line counts, with null counts when the comparison exceeds the work budget.
 */
export function replacementLines(
  oldText: string | null,
  newText: string,
): Pick<ToolFileLines, 'added' | 'removed'> {
  const split = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const before = split(oldText ?? '');
  const after = split(newText);
  let start = 0;
  let endBefore = before.length;
  let endAfter = after.length;
  while (start < endBefore && start < endAfter && before[start] === after[start]) start++;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const removed = endBefore - start;
  const added = endAfter - start;
  if (removed === 0 || added === 0) return { removed, added };
  if (removed * added > 250_000) return { removed: null, added: null };

  const lengths = new Uint32Array(added + 1);
  for (let row = start; row < endBefore; row++) {
    let diagonal = 0;
    for (let col = 1; col <= added; col++) {
      const above = lengths[col] ?? 0;
      lengths[col] =
        before[row] === after[start + col - 1]
          ? diagonal + 1
          : Math.max(above, lengths[col - 1] ?? 0);
      diagonal = above;
    }
  }
  const kept = lengths[added] ?? 0;
  return { removed: removed - kept, added: added - kept };
}

/** A bounded copy of tool output received before a final tool result. */
export class ToolOutput {
  private text = '';
  private truncated = false;
  private received = false;

  /**
   * Adds an output fragment, or replaces an earlier snapshot of the output.
   * @param text - Driver output.
   * @param replace - Whether this is a full snapshot.
   */
  add(text: string, replace = false): void {
    if (replace) {
      this.text = '';
      this.truncated = false;
    }
    this.received = true;
    if (this.truncated) return;
    const available = MAX_EVENT_TEXT_CHARS - this.text.length;
    this.truncated = text.length > available;
    if (available > 0) this.text += sliceText(text, available);
  }

  /**
   * Returns the buffered result with any truncation recorded.
   * @param fallback - Final output to use when no fragments were received.
   * @returns The result text and truncation flag.
   */
  result(fallback: string): { output: string; truncated: boolean } {
    if (!this.truncated) return { output: this.received ? this.text : fallback, truncated: false };
    return { output: secrets.redactPartialTail(this.text) + TRUNCATION_NOTE, truncated: true };
  }
}
