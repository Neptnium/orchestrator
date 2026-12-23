/**
 * The anchor GitHub gives a heading: lower case, punctuation removed,
 * spaces turned into hyphens (letters of every script are kept).
 *
 * @param text - The heading's text.
 * @returns The anchor, possibly empty.
 */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/**
 * Anchors of one document: a repeated heading gets `-1`, `-2`, as on GitHub.
 *
 * @returns A function giving the next heading's anchor (empty when the
 *   heading has no letter or digit).
 */
export function createSlugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text) => {
    const base = headingSlug(text);
    if (base === '') return '';
    let slug = base;
    let count = seen.get(base) ?? 0;
    while (seen.has(slug)) {
      count += 1;
      slug = `${base}-${String(count)}`;
    }
    seen.set(base, count);
    seen.set(slug, 0);
    return slug;
  };
}
