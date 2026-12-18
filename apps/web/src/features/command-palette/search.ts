/*
 * Fuzzy search of the command palette. A query is split into words; every
 * word must match the item, and the item's score is the sum of its words'
 * best matches. A word matches a text as, from best to worst: the whole
 * text, its start, the start of one of its words, a substring, or a
 * subsequence of its letters ("prjs" finds "Projects").
 */

/** A matched span of a title, as character offsets (end exclusive). */
export interface MatchSpan {
  /** First matched character. */
  start: number;
  /** One past the last matched character. */
  end: number;
}

/** How well one word matches one text. */
interface WordMatch {
  /** Higher is better. */
  score: number;
  /** Matched spans of the text, sorted and disjoint. */
  spans: MatchSpan[];
}

/** Score of a word equal to the whole text. */
const SCORE_EXACT = 1000;

/** Score of a word at the start of the text. */
const SCORE_PREFIX = 800;

/** Score of a word at the start of a later word of the text. */
const SCORE_WORD_PREFIX = 600;

/** Score of a word found inside a text word. */
const SCORE_SUBSTRING = 400;

/** Score of a word whose letters appear in order. */
const SCORE_SUBSEQUENCE = 150;

/** The part of a secondary text's score that counts (subtitles and keywords weigh less than the title). */
const SECONDARY_WEIGHT = 0.5;

/** Subsequence matches need at least this many letters, so "a" does not match everything. */
const SUBSEQUENCE_MIN_LENGTH = 3;

/**
 * Splits a query into lower-case words.
 *
 * @param query - What the user typed.
 * @returns Non-empty words.
 */
export function queryWords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Whether a character starts a word of a text: the first one, or one after a
 * separator or a lower-to-upper change.
 *
 * @param text - Original-case text.
 * @param index - Position of the character.
 * @returns True at a word start.
 */
function startsWord(text: string, index: number): boolean {
  if (index === 0) return true;
  const before = text.charAt(index - 1);
  if (/[\s\-_./:·,()[\]]/.test(before)) return true;
  return before === before.toLowerCase() && text.charAt(index) !== text.charAt(index).toLowerCase();
}

/**
 * Matches one word against one text.
 *
 * @param word - Lower-case query word.
 * @param text - Text to search, original case.
 * @returns The match, or null when the word is not in the text.
 */
export function matchWord(word: string, text: string): WordMatch | null {
  const lower = text.toLowerCase();
  if (lower === word) return { score: SCORE_EXACT, spans: [{ start: 0, end: text.length }] };
  if (lower.startsWith(word)) {
    return { score: SCORE_PREFIX, spans: [{ start: 0, end: word.length }] };
  }
  let at = lower.indexOf(word);
  let substring: number | null = null;
  while (at !== -1) {
    if (startsWord(text, at)) {
      return {
        // Earlier words rank higher.
        score: SCORE_WORD_PREFIX - Math.min(at, 100) / 2,
        spans: [{ start: at, end: at + word.length }],
      };
    }
    substring ??= at;
    at = lower.indexOf(word, at + 1);
  }
  if (substring !== null) {
    return {
      score: SCORE_SUBSTRING - Math.min(substring, 100) / 2,
      spans: [{ start: substring, end: substring + word.length }],
    };
  }
  if (word.length < SUBSEQUENCE_MIN_LENGTH) return null;
  const spans: MatchSpan[] = [];
  let cursor = 0;
  let gaps = 0;
  for (const letter of word) {
    const found = lower.indexOf(letter, cursor);
    if (found === -1) return null;
    const last = spans.at(-1);
    if (last !== undefined && last.end === found) last.end = found + 1;
    else {
      spans.push({ start: found, end: found + 1 });
      gaps += found - cursor;
    }
    cursor = found + 1;
  }
  return { score: Math.max(SCORE_SUBSEQUENCE - gaps - spans.length * 5, 1), spans };
}

/**
 * Merges overlapping or touching spans.
 *
 * @param spans - Spans in any order.
 * @returns Sorted, disjoint spans.
 */
export function mergeSpans(spans: readonly MatchSpan[]): MatchSpan[] {
  const merged: MatchSpan[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}

/** What an item exposes to the search. */
export interface Searchable {
  /** Main text; matches here are highlighted. */
  title: string;
  /** Context line (a project name, "Settings"); matches count for less. */
  subtitle?: string;
  /** Extra terms that find the item without being shown ("logout" for "Sign out"). */
  keywords?: readonly string[];
}

/** An item's match for a query. */
export interface ItemMatch {
  /** Sum of the best score of each query word; higher is better. */
  score: number;
  /** Matched spans of the title. */
  spans: MatchSpan[];
}

/**
 * Scores an item against a query.
 *
 * @param query - What the user typed.
 * @param item - The item's searchable text.
 * @returns The match, or null when some word of the query matches nothing.
 *   An empty query matches everything with a score of 0.
 */
export function matchItem(query: string, item: Searchable): ItemMatch | null {
  const words = queryWords(query);
  if (words.length === 0) return { score: 0, spans: [] };
  let score = 0;
  const spans: MatchSpan[] = [];
  for (const word of words) {
    const title = matchWord(word, item.title);
    let best = title?.score ?? 0;
    if (title !== null) spans.push(...title.spans);
    for (const text of [item.subtitle, ...(item.keywords ?? [])]) {
      if (text === undefined) continue;
      const other = matchWord(word, text);
      if (other !== null && other.score * SECONDARY_WEIGHT > best)
        best = other.score * SECONDARY_WEIGHT;
    }
    if (best === 0) return null;
    score += best;
  }
  // A shorter title is the closer answer to the same words.
  return { score: score - item.title.length / 100, spans: mergeSpans(spans) };
}

/** An item with the match that found it. */
export interface Ranked<T> {
  /** The item. */
  item: T;
  /** Its match. */
  match: ItemMatch;
}

/**
 * Filters items to those matching the query and sorts them best first; ties
 * keep their original order. An empty query keeps every item in order.
 *
 * @param query - What the user typed.
 * @param items - Candidates.
 * @param searchable - Reads the searchable text of an item.
 * @returns The matching items with their matches.
 */
export function rankItems<T>(
  query: string,
  items: readonly T[],
  searchable: (item: T) => Searchable,
): Ranked<T>[] {
  const ranked: { entry: Ranked<T>; index: number }[] = [];
  items.forEach((item, index) => {
    const match = matchItem(query, searchable(item));
    if (match !== null) ranked.push({ entry: { item, match }, index });
  });
  ranked.sort((a, b) => b.entry.match.score - a.entry.match.score || a.index - b.index);
  return ranked.map(({ entry }) => entry);
}
