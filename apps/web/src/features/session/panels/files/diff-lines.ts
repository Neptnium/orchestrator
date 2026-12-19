import {
  MAX_REVIEW_ANCHOR_LINES,
  MAX_REVIEW_QUOTE_LENGTH,
  type ReviewAnchor,
  type WorkspaceReviewScope,
} from '@app/protocol';

/** A row in the unified diff with source positions on each available side. */
export interface DiffLine {
  hunk: number;
  marker: '' | ' ' | '+' | '-';
  text: string;
  old: number | null;
  new: number | null;
}

type Side = ReviewAnchor['side'];
type SourceLine = { number: number; row: number; hunk: number; text: string };

/** Visible source positions indexed by side for anchoring. */
export type DiffSides = Record<Side, SourceLine[]>;

/**
 * Parses source line numbers while retaining diff headers and annotations.
 * @param patch - One Git unified patch.
 * @returns Renderable rows.
 */
export function diffLines(patch: string): DiffLine[] {
  let hunk = -1;
  let old = 0;
  let next = 0;
  return patch
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (header !== null) {
        hunk++;
        old = Number(header[1]);
        next = Number(header[2]);
      }
      const first = line.charAt(0);
      if (header === null && hunk >= 0 && (first === ' ' || first === '+' || first === '-')) {
        return {
          hunk,
          marker: first,
          text: line.slice(1),
          old: first === '+' ? null : old++,
          new: first === '-' ? null : next++,
        };
      }
      return { hunk, marker: '', text: line, old: null, new: null };
    });
}

/**
 * Projects a unified patch onto its old and new sides.
 * @param rows - Parsed patch rows.
 * @returns Visible source lines in source order for each side.
 */
export function diffSides(rows: DiffLine[]): DiffSides {
  const projection: DiffSides = { old: [], new: [] };
  for (const [row, line] of rows.entries()) {
    for (const side of ['old', 'new'] as const) {
      const number = line[side];
      if (number !== null) projection[side].push({ number, row, hunk: line.hunk, text: line.text });
    }
  }
  return projection;
}

/**
 * Captures a contiguous selection inside one visible hunk.
 * @param lines - Source lines on the selected side.
 * @param first - Selection start as clicked.
 * @param last - Selection end as clicked.
 * @returns Source range, quote and position below the last selected row.
 */
export function diffSelection(lines: SourceLine[], first: number, last: number) {
  const start = Math.min(first, last);
  const end = Math.max(first, last);
  if (end - start >= MAX_REVIEW_ANCHOR_LINES) return null;
  const offset = lines.findIndex(({ number }) => number === start);
  if (offset === -1) return null;
  const selected = lines.slice(offset, offset + end - start + 1);
  const tail = selected.at(-1);
  if (
    tail === undefined ||
    tail.number !== end ||
    selected.some((line, index) => line.hunk !== tail.hunk || line.number !== start + index)
  )
    return null;
  const quote = selected.map(({ text }) => text).join('\n');
  if (quote.length > MAX_REVIEW_QUOTE_LENGTH) return null;
  return { start, end, quote, row: tail.row };
}

/**
 * Places an anchor at its original range or its sole exact match after a patch change.
 * @param sides - Current patch source lines for each side.
 * @param anchor - Stored selection.
 * @param identity - Current file patch identity.
 * @returns The last row of the match, or null when the location is outdated.
 */
export function locateReviewAnchor(sides: DiffSides, anchor: ReviewAnchor, identity: string) {
  const lines = sides[anchor.side];
  if (anchor.identity === identity) {
    const current = diffSelection(lines, anchor.start, anchor.end);
    return current?.quote === anchor.quote ? current : null;
  }
  const quoted = anchor.quote.split('\n');
  let match: ReturnType<typeof diffSelection> = null;
  for (const [offset, first] of lines.entries()) {
    const last = lines[offset + quoted.length - 1];
    if (
      last === undefined ||
      last.hunk !== first.hunk ||
      last.number !== first.number + quoted.length - 1 ||
      !quoted.every((text, index) => lines[offset + index]?.text === text)
    )
      continue;
    if (match !== null) return null;
    match = { start: first.number, end: last.number, quote: anchor.quote, row: last.row };
  }
  return match;
}

/**
 * Identifies a scope and its revision endpoints for comparison and selection.
 * @param comparison - Selected review comparison.
 * @returns A stable scope key.
 */
export function reviewComparisonKey(comparison: WorkspaceReviewScope): string {
  switch (comparison.scope) {
    case 'commit':
      return comparison.commit;
    case 'range':
      return `${comparison.from}..${comparison.to}`;
    default:
      return comparison.scope;
  }
}
